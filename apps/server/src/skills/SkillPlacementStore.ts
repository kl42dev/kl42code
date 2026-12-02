// @effect-diagnostics-next-line nodeBuiltinImport:off -- Random 32-hex placement identifiers use Node crypto.
import * as NodeCrypto from "node:crypto";

import { ProjectId, ThreadId } from "@t3tools/contracts";
import {
  LibraryComponentId,
  LibraryContentDigest,
  LibraryPackageId,
  LibraryRevisionId,
  isPortablePathSegment,
} from "@t3tools/contracts/library";
import { SkillOperationId } from "@t3tools/contracts/skillOperations";
import * as NodeSqlite from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { skillLeafKey } from "./skillOperationClaims.ts";

const LOCATOR_JSON_BYTES_LIMIT = 8192;
const OWNED_ROOT_ID_BYTES_LIMIT = 1024;
const CHECKOUT_KEY_BYTES_LIMIT = 1024;
const LIST_LIMIT = 4096;
const STRICT_SCHEMA = { onExcessProperty: "error" } as const;

export const SkillPlacementId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u)).pipe(
  Schema.brand("SkillPlacementId"),
);
export type SkillPlacementId = typeof SkillPlacementId.Type;

export const SkillPlacementStoreErrorReason = Schema.Literals([
  "target-conflict",
  "physical-conflict",
  "invalid-input",
  "corrupt-row",
]);
export type SkillPlacementStoreErrorReason = typeof SkillPlacementStoreErrorReason.Type;

export class SkillPlacementStoreError extends Schema.TaggedError<
  SkillPlacementStoreError,
  { readonly brand: unique symbol }
>()("SkillPlacementStoreError", {
  reason: SkillPlacementStoreErrorReason,
  detail: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail === undefined
      ? `Skill placement store failed: ${this.reason}.`
      : `Skill placement store failed (${this.reason}): ${this.detail}`;
  }
}

const DecimalId = Schema.String.check(Schema.isPattern(/^-?(?:0|[1-9][0-9]{0,20})$/u));
const LocatorIdentitySchema = Schema.Struct({
  dev: DecimalId,
  ino: DecimalId,
});
const LocatorDirectorySchema = Schema.Struct({
  path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  identity: LocatorIdentitySchema,
});
const LocatorGitSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("owned"),
    commonDir: LocatorDirectorySchema,
    gitDir: LocatorDirectorySchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("none"),
    reason: Schema.Literals(["environment", "no-repository", "task-folder"]),
  }),
]);

export const SkillCheckoutLocatorSchema = Schema.Struct({
  version: Schema.Literal(1),
  scope: Schema.Literals(["environment", "registered", "worktree"]),
  projectId: Schema.NullOr(ProjectId),
  threadId: Schema.NullOr(ThreadId),
  checkoutKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  workspaceRoot: Schema.NullOr(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  ),
  rootKind: Schema.Literal(".agents/skills"),
  boundary: LocatorDirectorySchema,
  parents: Schema.Array(LocatorDirectorySchema).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  parent: LocatorDirectorySchema,
  git: LocatorGitSchema,
});
export type SkillCheckoutLocator = typeof SkillCheckoutLocatorSchema.Type;

const StoredLocatorSchema = Schema.fromJsonString(SkillCheckoutLocatorSchema);
const encodeLocator = Schema.encodeEffect(StoredLocatorSchema);
const decodeLocator = Schema.decodeUnknownEffect(StoredLocatorSchema);

const isPlacementId = Schema.is(SkillPlacementId);
const isPackageId = Schema.is(LibraryPackageId);
const isRevisionId = Schema.is(LibraryRevisionId);
const isComponentId = Schema.is(LibraryComponentId);
const isDigest = Schema.is(LibraryContentDigest);
const isOperationId = Schema.is(SkillOperationId);
const isProjectId = Schema.is(ProjectId);

const ENTRY_IDENTITY_PATTERN = /^dev:(-?(?:0|[1-9][0-9]{0,20})):ino:(-?(?:0|[1-9][0-9]{0,20}))$/u;
const ASCII_TOKEN_PATTERN = /^[!-~]+$/u;

export function formatSkillEntryIdentity(identity: {
  readonly dev: bigint;
  readonly ino: bigint;
}): string {
  return `dev:${identity.dev.toString()}:ino:${identity.ino.toString()}`;
}

export function parseSkillEntryIdentity(
  value: string,
): { readonly dev: bigint; readonly ino: bigint } | null {
  const match = ENTRY_IDENTITY_PATTERN.exec(value);
  if (match === null) {
    return null;
  }
  return {
    dev: BigInt(match[1]!),
    ino: BigInt(match[2]!),
  };
}

export interface SkillPlacementRecord {
  readonly placementId: SkillPlacementId;
  readonly scopeKind: "environment" | "project";
  readonly projectId: ProjectId | null;
  readonly checkoutKey: string | null;
  readonly rootKind: ".agents/skills";
  readonly leaf: string;
  readonly leafKey: string;
  readonly mode: "link" | "copy";
  readonly packageId: LibraryPackageId;
  readonly revisionId: LibraryRevisionId;
  readonly componentId: LibraryComponentId;
  readonly intent: "active" | "unlinked";
  readonly installedFingerprint: LibraryContentDigest | null;
  readonly materializedTreeDigest: LibraryContentDigest | null;
  readonly requiresClaudeAlias: boolean;
  readonly rowVersion: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastOperationId: SkillOperationId | null;
}

export interface SkillRealizationRecord {
  readonly placementId: SkillPlacementId;
  readonly checkoutKey: string;
  readonly aliasKind: "neutral";
  readonly checkoutLocator: SkillCheckoutLocator;
  readonly ownedRootId: string;
  readonly leaf: string;
  readonly leafKey: string;
  readonly entryIdentity: { readonly dev: bigint; readonly ino: bigint } | null;
  readonly literalTarget: string | null;
  readonly treeFingerprint: LibraryContentDigest | null;
  readonly revisionId: LibraryRevisionId;
  readonly observedState: "present" | "missing" | "conflict";
}

export interface SkillPlacementWithRealizations {
  readonly placement: SkillPlacementRecord;
  readonly realizations: ReadonlyArray<SkillRealizationRecord>;
}

export interface CheckFreshCopySlotInput {
  readonly scopeKind: "environment" | "project";
  readonly projectId: ProjectId | null;
  readonly checkoutKey: string | null;
  readonly rootKind: ".agents/skills";
  readonly ownedRootId: string;
  readonly leafKey: string;
}

export type FreshCopySlotVacancy =
  | { readonly kind: "vacant" }
  | { readonly kind: "target-conflict"; readonly placementId: SkillPlacementId }
  | {
      readonly kind: "physical-conflict";
      readonly placementId: SkillPlacementId;
      readonly checkoutKey: string;
    };

export interface InsertCopyPlacementInput {
  readonly placementId?: SkillPlacementId;
  readonly scopeKind: "environment" | "project";
  readonly projectId: ProjectId | null;
  readonly placementCheckoutKey: string | null;
  readonly realizationCheckoutKey: string;
  readonly rootKind: ".agents/skills";
  readonly leaf: string;
  readonly packageId: LibraryPackageId;
  readonly revisionId: LibraryRevisionId;
  readonly componentId: LibraryComponentId;
  readonly installedFingerprint: LibraryContentDigest;
  readonly treeFingerprint: LibraryContentDigest;
  readonly entryIdentity: { readonly dev: bigint; readonly ino: bigint };
  readonly ownedRootId: string;
  readonly checkoutLocator: SkillCheckoutLocator;
  readonly lastOperationId: SkillOperationId | null;
}

interface PlacementRow {
  readonly placement_id: string;
  readonly scope_kind: string;
  readonly project_id: string | null;
  readonly checkout_key: string | null;
  readonly root_kind: string;
  readonly leaf: string;
  readonly leaf_key: string;
  readonly mode: string;
  readonly package_id: string;
  readonly revision_id: string;
  readonly component_id: string;
  readonly intent: string;
  readonly installed_fingerprint: string | null;
  readonly materialized_tree_digest: string | null;
  readonly requires_claude_alias: number;
  readonly row_version: number;
  readonly created_at: number;
  readonly updated_at: number;
  readonly last_operation_id: string | null;
}

interface RealizationRow {
  readonly placement_id: string;
  readonly checkout_key: string;
  readonly alias_kind: string;
  readonly checkout_locator_json: string;
  readonly owned_root_id: string;
  readonly leaf: string;
  readonly leaf_key: string;
  readonly entry_identity: string | null;
  readonly literal_target: string | null;
  readonly tree_fingerprint: string | null;
  readonly revision_id: string;
  readonly observed_state: string;
}

const storeError = (
  reason: SkillPlacementStoreErrorReason,
  detail?: string,
  cause?: unknown,
): SkillPlacementStoreError =>
  new SkillPlacementStoreError({
    reason,
    ...(detail === undefined ? {} : { detail }),
    ...(cause === undefined ? {} : { cause }),
  });

const validCheckoutKey = (value: string): boolean =>
  value.length > 0 &&
  !value.includes("\0") &&
  Buffer.byteLength(value, "utf8") <= CHECKOUT_KEY_BYTES_LIMIT;

const validOwnedRootId = (value: string): boolean =>
  ASCII_TOKEN_PATTERN.test(value) && Buffer.byteLength(value, "utf8") <= OWNED_ROOT_ID_BYTES_LIMIT;

const decodePlacementRow = (
  row: PlacementRow,
): Effect.Effect<SkillPlacementRecord, SkillPlacementStoreError> => {
  if (
    !isPlacementId(row.placement_id) ||
    (row.scope_kind !== "environment" && row.scope_kind !== "project") ||
    (row.project_id !== null && !isProjectId(row.project_id)) ||
    row.root_kind !== ".agents/skills" ||
    (row.mode !== "link" && row.mode !== "copy") ||
    !isPackageId(row.package_id) ||
    !isRevisionId(row.revision_id) ||
    !isComponentId(row.component_id) ||
    (row.intent !== "active" && row.intent !== "unlinked") ||
    (row.installed_fingerprint !== null && !isDigest(row.installed_fingerprint)) ||
    (row.materialized_tree_digest !== null && !isDigest(row.materialized_tree_digest)) ||
    (row.requires_claude_alias !== 0 && row.requires_claude_alias !== 1) ||
    (row.last_operation_id !== null && !isOperationId(row.last_operation_id))
  ) {
    return Effect.fail(
      storeError("corrupt-row", `Invalid skill_placements row ${row.placement_id}`),
    );
  }
  return Effect.succeed({
    placementId: row.placement_id,
    scopeKind: row.scope_kind,
    projectId: row.project_id,
    checkoutKey: row.checkout_key,
    rootKind: row.root_kind,
    leaf: row.leaf,
    leafKey: row.leaf_key,
    mode: row.mode,
    packageId: row.package_id,
    revisionId: row.revision_id,
    componentId: row.component_id,
    intent: row.intent,
    installedFingerprint: row.installed_fingerprint,
    materializedTreeDigest: row.materialized_tree_digest,
    requiresClaudeAlias: row.requires_claude_alias === 1,
    rowVersion: row.row_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastOperationId: row.last_operation_id,
  });
};

const decodeRealizationRow = Effect.fn("SkillPlacementStore.decodeRealizationRow")(function* (
  row: RealizationRow,
) {
  if (
    !isPlacementId(row.placement_id) ||
    row.alias_kind !== "neutral" ||
    !isRevisionId(row.revision_id) ||
    (row.tree_fingerprint !== null && !isDigest(row.tree_fingerprint)) ||
    (row.observed_state !== "present" &&
      row.observed_state !== "missing" &&
      row.observed_state !== "conflict")
  ) {
    return yield* storeError(
      "corrupt-row",
      `Invalid skill_realizations row for placement ${row.placement_id}`,
    );
  }
  const entryIdentity =
    row.entry_identity === null ? null : parseSkillEntryIdentity(row.entry_identity);
  if (row.entry_identity !== null && entryIdentity === null) {
    return yield* storeError(
      "corrupt-row",
      `Invalid entry_identity in skill_realizations for placement ${row.placement_id}`,
    );
  }
  const checkoutLocator = yield* decodeLocator(row.checkout_locator_json, STRICT_SCHEMA).pipe(
    Effect.mapError((cause) =>
      storeError(
        "corrupt-row",
        `Invalid checkout_locator_json in skill_realizations for placement ${row.placement_id}`,
        cause,
      ),
    ),
  );
  return {
    placementId: row.placement_id,
    checkoutKey: row.checkout_key,
    aliasKind: row.alias_kind,
    checkoutLocator,
    ownedRootId: row.owned_root_id,
    leaf: row.leaf,
    leafKey: row.leaf_key,
    entryIdentity,
    literalTarget: row.literal_target,
    treeFingerprint: row.tree_fingerprint,
    revisionId: row.revision_id,
    observedState: row.observed_state,
  } satisfies SkillRealizationRecord;
});

export interface SkillPlacementStoreShape {
  readonly checkFreshCopySlotVacant: (
    input: CheckFreshCopySlotInput,
  ) => Effect.Effect<FreshCopySlotVacancy, SkillPlacementStoreError | SqlError.SqlError>;
  readonly insertCopyPlacement: (
    input: InsertCopyPlacementInput,
  ) => Effect.Effect<SkillPlacementWithRealizations, SkillPlacementStoreError | SqlError.SqlError>;
  readonly findPlacementById: (
    placementId: SkillPlacementId,
  ) => Effect.Effect<
    Option.Option<SkillPlacementWithRealizations>,
    SkillPlacementStoreError | SqlError.SqlError
  >;
  readonly findPlacementByLastOperationId: (
    opId: SkillOperationId,
  ) => Effect.Effect<
    Option.Option<SkillPlacementWithRealizations>,
    SkillPlacementStoreError | SqlError.SqlError
  >;
  readonly listPlacementsByProject: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<SkillPlacementWithRealizations>,
    SkillPlacementStoreError | SqlError.SqlError
  >;
  readonly listEnvironmentPlacements: () => Effect.Effect<
    ReadonlyArray<SkillPlacementWithRealizations>,
    SkillPlacementStoreError | SqlError.SqlError
  >;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const durable = NodeSqlite.withDurableTransaction(sql);

  const probeSlotVacancy = Effect.fn("SkillPlacementStore.probeSlotVacancy")(function* (
    input: CheckFreshCopySlotInput,
  ): Effect.fn.Return<FreshCopySlotVacancy, SkillPlacementStoreError | SqlError.SqlError> {
    const normalizedProjectId = input.projectId ?? "";
    const normalizedCheckoutKey = input.checkoutKey ?? "";
    const [semanticMatch] = yield* sql<{ readonly placement_id: string }>`
      SELECT placement_id
      FROM skill_placements
      WHERE intent = 'active'
        AND scope_kind = ${input.scopeKind}
        AND COALESCE(project_id, '') = ${normalizedProjectId}
        AND COALESCE(checkout_key, '') = ${normalizedCheckoutKey}
        AND root_kind = ${input.rootKind}
        AND leaf_key = ${input.leafKey}
      LIMIT 1
    `;
    if (semanticMatch !== undefined) {
      if (!isPlacementId(semanticMatch.placement_id)) {
        return yield* storeError("corrupt-row", "Corrupt placement_id on active semantic match.");
      }
      return { kind: "target-conflict", placementId: semanticMatch.placement_id };
    }

    const [physicalMatch] = yield* sql<{
      readonly placement_id: string;
      readonly checkout_key: string;
    }>`
      SELECT placement_id, checkout_key
      FROM skill_realizations
      WHERE observed_state = 'present'
        AND owned_root_id = ${input.ownedRootId}
        AND leaf_key = ${input.leafKey}
      LIMIT 1
    `;
    if (physicalMatch !== undefined) {
      if (!isPlacementId(physicalMatch.placement_id)) {
        return yield* storeError("corrupt-row", "Corrupt placement_id on present physical match.");
      }
      return {
        kind: "physical-conflict",
        placementId: physicalMatch.placement_id,
        checkoutKey: physicalMatch.checkout_key,
      };
    }

    return { kind: "vacant" };
  });

  const checkFreshCopySlotVacant: SkillPlacementStoreShape["checkFreshCopySlotVacant"] = Effect.fn(
    "SkillPlacementStore.checkFreshCopySlotVacant",
  )(function* (input) {
    if (
      (input.scopeKind === "project") !== (input.projectId !== null) ||
      (input.scopeKind === "project") !== (input.checkoutKey !== null) ||
      (input.checkoutKey !== null && !validCheckoutKey(input.checkoutKey)) ||
      !validOwnedRootId(input.ownedRootId) ||
      input.leafKey !== skillLeafKey(input.leafKey) ||
      input.leafKey.length === 0
    ) {
      return yield* storeError("invalid-input", "Invalid fresh Copy slot vacancy check input.");
    }
    return yield* probeSlotVacancy(input);
  });

  const insertCopyPlacement: SkillPlacementStoreShape["insertCopyPlacement"] = Effect.fn(
    "SkillPlacementStore.insertCopyPlacement",
  )(function* (input) {
    const normalizedLeaf = input.leaf.normalize("NFC");
    if (
      normalizedLeaf !== input.leaf ||
      !isPortablePathSegment(normalizedLeaf) ||
      (input.scopeKind === "project") !== (input.projectId !== null) ||
      (input.scopeKind === "project") !== (input.placementCheckoutKey !== null) ||
      (input.placementCheckoutKey !== null && !validCheckoutKey(input.placementCheckoutKey)) ||
      !validCheckoutKey(input.realizationCheckoutKey) ||
      !validOwnedRootId(input.ownedRootId) ||
      !isPackageId(input.packageId) ||
      !isRevisionId(input.revisionId) ||
      !isComponentId(input.componentId) ||
      !isDigest(input.installedFingerprint) ||
      !isDigest(input.treeFingerprint) ||
      (input.lastOperationId !== null && !isOperationId(input.lastOperationId)) ||
      (input.placementId !== undefined && !isPlacementId(input.placementId))
    ) {
      return yield* storeError("invalid-input", "Invalid Copy placement insert input.");
    }

    const leafKey = skillLeafKey(normalizedLeaf);
    const locatorJson = yield* encodeLocator(input.checkoutLocator, STRICT_SCHEMA).pipe(
      Effect.mapError((cause) =>
        storeError("invalid-input", "Checkout locator failed schema validation.", cause),
      ),
    );
    if (Buffer.byteLength(locatorJson, "utf8") > LOCATOR_JSON_BYTES_LIMIT) {
      return yield* storeError("invalid-input", "Encoded checkout locator exceeds 8192 bytes.");
    }

    const placementId =
      input.placementId ?? SkillPlacementId.make(NodeCrypto.randomBytes(16).toString("hex"));
    const entryIdentityText = formatSkillEntryIdentity(input.entryIdentity);
    const now = yield* Clock.currentTimeMillis;

    yield* durable(
      Effect.gen(function* () {
        const vacancy = yield* probeSlotVacancy({
          scopeKind: input.scopeKind,
          projectId: input.projectId,
          checkoutKey: input.placementCheckoutKey,
          rootKind: input.rootKind,
          ownedRootId: input.ownedRootId,
          leafKey,
        });
        if (vacancy.kind === "target-conflict") {
          return yield* storeError(
            "target-conflict",
            `Active placement ${vacancy.placementId} already occupies this semantic target.`,
          );
        }
        if (vacancy.kind === "physical-conflict") {
          return yield* storeError(
            "physical-conflict",
            `Present realization for placement ${vacancy.placementId} already occupies this physical leaf.`,
          );
        }

        yield* sql`
          INSERT INTO skill_placements (
            placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key,
            mode, package_id, revision_id, component_id, intent, installed_fingerprint,
            materialized_tree_digest, requires_claude_alias, row_version, created_at,
            updated_at, last_operation_id
          ) VALUES (
            ${placementId}, ${input.scopeKind}, ${input.projectId}, ${input.placementCheckoutKey},
            ${input.rootKind}, ${normalizedLeaf}, ${leafKey}, 'copy', ${input.packageId},
            ${input.revisionId}, ${input.componentId}, 'active', ${input.installedFingerprint},
            NULL, 0, 1, ${now}, ${now}, ${input.lastOperationId}
          )
        `;

        yield* sql`
          INSERT INTO skill_realizations (
            placement_id, checkout_key, alias_kind, checkout_locator_json, owned_root_id,
            leaf, leaf_key, entry_identity, literal_target, tree_fingerprint, revision_id,
            observed_state
          ) VALUES (
            ${placementId}, ${input.realizationCheckoutKey}, 'neutral', ${locatorJson},
            ${input.ownedRootId}, ${normalizedLeaf}, ${leafKey}, ${entryIdentityText}, NULL,
            ${input.treeFingerprint}, ${input.revisionId}, 'present'
          )
        `;
      }),
    );

    return {
      placement: {
        placementId,
        scopeKind: input.scopeKind,
        projectId: input.projectId,
        checkoutKey: input.placementCheckoutKey,
        rootKind: input.rootKind,
        leaf: normalizedLeaf,
        leafKey,
        mode: "copy",
        packageId: input.packageId,
        revisionId: input.revisionId,
        componentId: input.componentId,
        intent: "active",
        installedFingerprint: input.installedFingerprint,
        materializedTreeDigest: null,
        requiresClaudeAlias: false,
        rowVersion: 1,
        createdAt: now,
        updatedAt: now,
        lastOperationId: input.lastOperationId,
      },
      realizations: [
        {
          placementId,
          checkoutKey: input.realizationCheckoutKey,
          aliasKind: "neutral",
          checkoutLocator: input.checkoutLocator,
          ownedRootId: input.ownedRootId,
          leaf: normalizedLeaf,
          leafKey,
          entryIdentity: input.entryIdentity,
          literalTarget: null,
          treeFingerprint: input.treeFingerprint,
          revisionId: input.revisionId,
          observedState: "present",
        },
      ],
    } satisfies SkillPlacementWithRealizations;
  });

  const hydratePlacements = Effect.fn("SkillPlacementStore.hydratePlacements")(function* (
    placementRows: ReadonlyArray<PlacementRow>,
  ): Effect.fn.Return<
    ReadonlyArray<SkillPlacementWithRealizations>,
    SkillPlacementStoreError | SqlError.SqlError
  > {
    if (placementRows.length === 0) {
      return [];
    }
    const placementIds = placementRows.map((row) => row.placement_id);
    const realizationRows = yield* sql<RealizationRow>`
      SELECT
        placement_id, checkout_key, alias_kind, checkout_locator_json, owned_root_id,
        leaf, leaf_key, entry_identity, literal_target, tree_fingerprint, revision_id,
        observed_state
      FROM skill_realizations
      WHERE ${sql.in("placement_id", placementIds)}
      ORDER BY placement_id, checkout_key, alias_kind
    `;

    // Decode all JSON payloads outside any SQL write transaction at the store boundary.
    const decodedRealizations = yield* Effect.forEach(realizationRows, decodeRealizationRow);
    const realizationsByPlacement = new Map<SkillPlacementId, Array<SkillRealizationRecord>>();
    for (const realization of decodedRealizations) {
      const list = realizationsByPlacement.get(realization.placementId);
      if (list === undefined) {
        realizationsByPlacement.set(realization.placementId, [realization]);
      } else {
        list.push(realization);
      }
    }

    const placements = yield* Effect.forEach(placementRows, decodePlacementRow);
    return placements.map((placement) => ({
      placement,
      realizations: realizationsByPlacement.get(placement.placementId) ?? [],
    }));
  });

  const findPlacementById: SkillPlacementStoreShape["findPlacementById"] = Effect.fn(
    "SkillPlacementStore.findPlacementById",
  )(function* (placementId) {
    if (!isPlacementId(placementId)) {
      return yield* storeError("invalid-input", "Invalid placementId.");
    }
    const rows = yield* sql<PlacementRow>`
      SELECT
        placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key,
        mode, package_id, revision_id, component_id, intent, installed_fingerprint,
        materialized_tree_digest, requires_claude_alias, row_version, created_at,
        updated_at, last_operation_id
      FROM skill_placements
      WHERE placement_id = ${placementId}
      LIMIT 1
    `;
    const hydrated = yield* hydratePlacements(rows);
    return Option.fromNullishOr(hydrated[0]);
  });

  const findPlacementByLastOperationId: SkillPlacementStoreShape["findPlacementByLastOperationId"] =
    Effect.fn("SkillPlacementStore.findPlacementByLastOperationId")(function* (opId) {
      if (!isOperationId(opId)) {
        return yield* storeError("invalid-input", "Invalid operationId.");
      }
      const rows = yield* sql<PlacementRow>`
        SELECT
          placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key,
          mode, package_id, revision_id, component_id, intent, installed_fingerprint,
          materialized_tree_digest, requires_claude_alias, row_version, created_at,
          updated_at, last_operation_id
        FROM skill_placements
        WHERE last_operation_id = ${opId}
        LIMIT 1
      `;
      const hydrated = yield* hydratePlacements(rows);
      return Option.fromNullishOr(hydrated[0]);
    });

  const listPlacementsByProject: SkillPlacementStoreShape["listPlacementsByProject"] = Effect.fn(
    "SkillPlacementStore.listPlacementsByProject",
  )(function* (projectId) {
    if (!isProjectId(projectId)) {
      return yield* storeError("invalid-input", "Invalid projectId.");
    }
    const rows = yield* sql<PlacementRow>`
      SELECT
        placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key,
        mode, package_id, revision_id, component_id, intent, installed_fingerprint,
        materialized_tree_digest, requires_claude_alias, row_version, created_at,
        updated_at, last_operation_id
      FROM skill_placements
      WHERE project_id = ${projectId}
      ORDER BY placement_id
      LIMIT ${LIST_LIMIT}
    `;
    return yield* hydratePlacements(rows);
  });

  const listEnvironmentPlacements: SkillPlacementStoreShape["listEnvironmentPlacements"] =
    Effect.fn("SkillPlacementStore.listEnvironmentPlacements")(function* () {
      const rows = yield* sql<PlacementRow>`
        SELECT
          placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key,
          mode, package_id, revision_id, component_id, intent, installed_fingerprint,
          materialized_tree_digest, requires_claude_alias, row_version, created_at,
          updated_at, last_operation_id
        FROM skill_placements
        WHERE scope_kind = 'environment'
        ORDER BY placement_id
        LIMIT ${LIST_LIMIT}
      `;
      return yield* hydratePlacements(rows);
    });

  return {
    checkFreshCopySlotVacant,
    insertCopyPlacement,
    findPlacementById,
    findPlacementByLastOperationId,
    listPlacementsByProject,
    listEnvironmentPlacements,
  } satisfies SkillPlacementStoreShape;
});

export class SkillPlacementStore extends Context.Service<
  SkillPlacementStore,
  SkillPlacementStoreShape
>()("t3/skills/SkillPlacementStore") {
  static readonly layer = Layer.effect(SkillPlacementStore, make);
}
