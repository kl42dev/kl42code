// @effect-diagnostics-next-line nodeBuiltinImport:off -- Random 32-hex placement identifiers use Node crypto.
import * as NodeCrypto from "node:crypto";

import { ProjectId } from "@t3tools/contracts";
import {
  LibraryComponentId,
  LibraryContentDigest,
  LibraryPackageId,
  LibraryRevisionId,
  isPortablePathSegment,
} from "@t3tools/contracts/library";
import { SkillOperationId, SkillPlacementId } from "@t3tools/contracts/skillOperations";
import * as NodeSqlite from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";

import {
  decodeSkillCheckoutWitnessJson,
  encodeSkillCheckoutWitnessJson,
  type SkillCheckoutWitness,
  type SkillCheckoutWitnessCodecError,
} from "./skillCheckoutWitness.ts";
import { pickSkillTreeIdentity, sameIdentity, type SkillTreeIdentity } from "./skillIdentity.ts";
import { skillLeafKey } from "./skillOperationClaims.ts";

const OWNED_ROOT_ID_BYTES_LIMIT = 1024;
const CHECKOUT_KEY_BYTES_LIMIT = 1024;
const LIST_LIMIT = 4096;
const INVENTORY_LIST_LIMIT = 1024;

export { SkillPlacementId };

export const SkillPlacementStoreErrorReason = Schema.Literals([
  "target-conflict",
  "physical-conflict",
  "version-conflict",
  "invalid-input",
  "limit",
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

export type SkillCheckoutLocator = SkillCheckoutWitness;

const isPlacementId = Schema.is(SkillPlacementId);
const isPackageId = Schema.is(LibraryPackageId);
const isRevisionId = Schema.is(LibraryRevisionId);
const isComponentId = Schema.is(LibraryComponentId);
const isDigest = Schema.is(LibraryContentDigest);
const isOperationId = Schema.is(SkillOperationId);
const isProjectId = Schema.is(ProjectId);

const ENTRY_IDENTITY_PATTERN =
  /^dev:(-?(?:0|[1-9][0-9]{0,20})):ino:(-?(?:0|[1-9][0-9]{0,20}))(?::birth:(-?(?:0|[1-9][0-9]{0,27})))?$/u;
const ASCII_TOKEN_PATTERN = /^[!-~]+$/u;

export function formatSkillEntryIdentity(identity: SkillTreeIdentity): string {
  const pair = `dev:${identity.dev}:ino:${identity.ino}`;
  return identity.birthtimeNs === undefined ? pair : `${pair}:birth:${identity.birthtimeNs}`;
}

export function parseSkillEntryIdentity(value: string): SkillTreeIdentity | null {
  const match = ENTRY_IDENTITY_PATTERN.exec(value);
  if (match === null) {
    return null;
  }
  return {
    dev: BigInt(match[1]!),
    ino: BigInt(match[2]!),
    ...(match[3] === undefined ? {} : { birthtimeNs: BigInt(match[3]) }),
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
  readonly entryIdentity: SkillTreeIdentity | null;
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
  readonly placementId?: SkillPlacementId;
}

export type FreshCopySlotVacancy =
  | { readonly kind: "vacant" }
  | { readonly kind: "target-conflict"; readonly placementId: SkillPlacementId }
  | {
      readonly kind: "physical-conflict";
      readonly placementId: SkillPlacementId;
      readonly checkoutKey: string;
    };

export interface CopyPlacementDraft {
  readonly placementId?: SkillPlacementId;
  readonly initialRowVersion?: number;
  readonly scopeKind: "environment" | "project";
  readonly projectId: ProjectId | null;
  readonly placementCheckoutKey: string | null;
  readonly realizationCheckoutKey: string;
  readonly rootKind: ".agents/skills";
  readonly leaf: string;
  readonly packageId: LibraryPackageId;
  readonly revisionId: LibraryRevisionId;
  readonly componentId: LibraryComponentId;
  readonly ownedRootId: string;
  readonly checkoutLocator: SkillCheckoutLocator;
}

export interface ValidatedCopyPlacementDraft {
  readonly placementId: SkillPlacementId | undefined;
  readonly initialRowVersion: number;
  readonly scopeKind: "environment" | "project";
  readonly projectId: ProjectId | null;
  readonly placementCheckoutKey: string | null;
  readonly realizationCheckoutKey: string;
  readonly rootKind: ".agents/skills";
  readonly leaf: string;
  readonly leafKey: string;
  readonly packageId: LibraryPackageId;
  readonly revisionId: LibraryRevisionId;
  readonly componentId: LibraryComponentId;
  readonly ownedRootId: string;
  readonly checkoutLocator: SkillCheckoutLocator;
  readonly checkoutLocatorJson: string;
}

export interface CopyPlacementInsertReceipt {
  readonly installedFingerprint: LibraryContentDigest;
  readonly treeFingerprint: LibraryContentDigest;
  readonly entryIdentity: SkillTreeIdentity;
  readonly lastOperationId: SkillOperationId | null;
}

export interface CopyPlacementUpdateDraft {
  readonly placementId: SkillPlacementId;
  readonly expectedRowVersion: number;
  readonly realizationCheckoutKey: string;
  readonly expectedOwnedRootId: string;
  readonly expectedEntryIdentity: SkillTreeIdentity;
  readonly packageId: LibraryPackageId;
  readonly revisionId: LibraryRevisionId;
  readonly componentId: LibraryComponentId;
}

export interface ValidatedCopyPlacementUpdateDraft {
  readonly placementId: SkillPlacementId;
  readonly expectedRowVersion: number;
  readonly realizationCheckoutKey: string;
  readonly expectedOwnedRootId: string;
  readonly expectedEntryIdentity: SkillTreeIdentity;
  readonly packageId: LibraryPackageId;
  readonly revisionId: LibraryRevisionId;
  readonly componentId: LibraryComponentId;
}

export interface CopyPlacementUpdateReceipt {
  readonly installedFingerprint: LibraryContentDigest;
  readonly treeFingerprint: LibraryContentDigest;
  readonly entryIdentity: SkillTreeIdentity;
  readonly lastOperationId: SkillOperationId | null;
}

export interface CopyPlacementDeleteDraft {
  readonly placementId: SkillPlacementId;
  readonly expectedRowVersion: number;
  readonly realizationCheckoutKey: string;
  readonly expectedOwnedRootId: string;
  readonly expectedEntryIdentity: SkillTreeIdentity;
}

export interface ValidatedCopyPlacementDeleteDraft {
  readonly placementId: SkillPlacementId;
  readonly expectedRowVersion: number;
  readonly realizationCheckoutKey: string;
  readonly expectedOwnedRootId: string;
  readonly expectedEntryIdentity: SkillTreeIdentity;
}

interface LinkRevision extends Pick<
  CopyPlacementDraft,
  "packageId" | "revisionId" | "componentId"
> {
  readonly materializedTreeDigest: LibraryContentDigest;
  readonly literalTarget: string;
}

export interface LinkPlacementDraft
  extends Omit<CopyPlacementDraft, "initialRowVersion" | "placementCheckoutKey">, LinkRevision {
  readonly requiresClaudeAlias: boolean;
}

export interface LinkForgetSnapshot extends Omit<
  LinkPlacementDraft,
  "placementId" | "checkoutLocator"
> {
  readonly checkoutLocatorJson: string;
  readonly createdAt: number;
}

export interface LinkCasDraft {
  readonly placementId: SkillPlacementId;
  readonly expectedRowVersion: number;
  readonly lastOperationId: SkillOperationId | null;
}

export type LinkTransition =
  | (LinkRevision & { readonly kind: "on"; readonly entryIdentity: SkillTreeIdentity })
  | { readonly kind: "off" | "missing" }
  | { readonly kind: "delete"; readonly expectedIntent: SkillPlacementRecord["intent"] }
  | { readonly kind: "restore"; readonly snapshot: LinkForgetSnapshot };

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
  const checkoutLocator = yield* decodeSkillCheckoutWitnessJson(row.checkout_locator_json).pipe(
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

const validLinkLiteral = (literalTarget: string): boolean =>
  literalTarget.startsWith("/") &&
  !literalTarget.includes("\0") &&
  Buffer.byteLength(literalTarget, "utf8") <= 4096;

const validLinkRevision = (revision: LinkRevision): boolean =>
  isPackageId(revision.packageId) &&
  isRevisionId(revision.revisionId) &&
  isComponentId(revision.componentId) &&
  isDigest(revision.materializedTreeDigest) &&
  validLinkLiteral(revision.literalTarget);

const withWitnessError = Effect.mapError((cause: SkillCheckoutWitnessCodecError) =>
  storeError(cause.reason === "limit" ? "limit" : "invalid-input", undefined, cause),
);

const validateLinkDraft = Effect.fn("SkillPlacementStore.validateLinkDraft")(function* (
  draft: Omit<LinkPlacementDraft, "checkoutLocator">,
) {
  if (
    (draft.scopeKind === "project") !== (draft.projectId !== null) ||
    (draft.projectId !== null && !isProjectId(draft.projectId)) ||
    (draft.requiresClaudeAlias && draft.scopeKind !== "project") ||
    draft.rootKind !== ".agents/skills" ||
    !isPortablePathSegment(draft.leaf) ||
    !validOwnedRootId(draft.ownedRootId) ||
    !validCheckoutKey(draft.realizationCheckoutKey) ||
    !validLinkRevision(draft)
  ) {
    return yield* storeError("invalid-input", "Invalid Link placement draft.");
  }
});

type LinkRealizationWrite = Pick<
  SkillRealizationRecord,
  "checkoutKey" | "checkoutLocator" | "ownedRootId" | "revisionId"
> & {
  readonly literalTarget: string;
} & (
    | { readonly observedState: "present"; readonly entryIdentity: SkillTreeIdentity }
    | { readonly observedState: "missing"; readonly entryIdentity: null }
  );

export interface SkillPlacementStoreShape {
  readonly insertLinkPlacement: (
    draft: LinkPlacementDraft,
    entryIdentity: SkillTreeIdentity,
    lastOperationId: SkillOperationId | null,
  ) => Effect.Effect<SkillPlacementId, SkillPlacementStoreError | SqlError.SqlError>;
  readonly transitionLinkPlacementCas: (
    draft: LinkCasDraft,
    transition: LinkTransition,
  ) => Effect.Effect<void, SkillPlacementStoreError | SqlError.SqlError>;
  readonly checkLinkVacant: (
    input: Omit<CheckFreshCopySlotInput, "checkoutKey"> & { linkOnly?: true },
    self?: LinkCasDraft,
  ) => Effect.Effect<void, SkillPlacementStoreError | SqlError.SqlError>;
  readonly checkFreshCopySlotVacant: (
    input: CheckFreshCopySlotInput,
  ) => Effect.Effect<FreshCopySlotVacancy, SkillPlacementStoreError | SqlError.SqlError>;
  readonly validateCopyPlacementDraft: (
    draft: CopyPlacementDraft,
  ) => Effect.Effect<ValidatedCopyPlacementDraft, SkillPlacementStoreError>;
  readonly insertCopyPlacement: (
    draft: ValidatedCopyPlacementDraft,
    receipt: CopyPlacementInsertReceipt,
  ) => Effect.Effect<SkillPlacementWithRealizations, SkillPlacementStoreError | SqlError.SqlError>;
  readonly validateCopyPlacementUpdateDraft: (
    draft: CopyPlacementUpdateDraft,
  ) => Effect.Effect<ValidatedCopyPlacementUpdateDraft, SkillPlacementStoreError>;
  readonly updateCopyPlacementCas: (
    draft: ValidatedCopyPlacementUpdateDraft,
    receipt: CopyPlacementUpdateReceipt,
  ) => Effect.Effect<SkillPlacementWithRealizations, SkillPlacementStoreError | SqlError.SqlError>;
  readonly validateCopyPlacementDeleteDraft: (
    draft: CopyPlacementDeleteDraft,
  ) => Effect.Effect<ValidatedCopyPlacementDeleteDraft, SkillPlacementStoreError>;
  readonly deleteCopyPlacementCas: (
    draft: ValidatedCopyPlacementDeleteDraft,
  ) => Effect.Effect<void, SkillPlacementStoreError | SqlError.SqlError>;
  readonly retireProjectPlacements: (
    projectId: ProjectId,
    afterCommit?: Effect.Effect<void>,
  ) => Effect.Effect<void, SkillPlacementStoreError | SqlError.SqlError>;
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
  readonly listActiveProjectLinks: () => Effect.Effect<
    ReadonlyArray<SkillPlacementWithRealizations>,
    SkillPlacementStoreError | SqlError.SqlError
  >;
  readonly writeLinkRealizations: (
    placementId: SkillPlacementId,
    expected: Pick<LinkRevision, "revisionId" | "materializedTreeDigest">,
    rows: ReadonlyArray<LinkRealizationWrite>,
  ) => Effect.Effect<void, SkillPlacementStoreError | SqlError.SqlError>;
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
  readonly listPlacementsForCheckout: (input: {
    readonly projectId: ProjectId | null;
    readonly checkoutKey: string;
  }) => Effect.Effect<
    {
      readonly entries: ReadonlyArray<SkillPlacementWithRealizations>;
      readonly truncated: boolean;
    },
    SkillPlacementStoreError | SqlError.SqlError
  >;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const durable = NodeSqlite.withDurableTransaction(sql);

  const placementColumns = sql`
    placement_id, scope_kind, project_id, checkout_key, root_kind, leaf, leaf_key,
    mode, package_id, revision_id, component_id, intent, installed_fingerprint,
    materialized_tree_digest, requires_claude_alias, row_version, created_at,
    updated_at, last_operation_id
  `;
  const realizationColumns = sql`
    placement_id, checkout_key, alias_kind, checkout_locator_json, owned_root_id,
    leaf, leaf_key, entry_identity, literal_target, tree_fingerprint, revision_id,
    observed_state
  `;

  const probeLinkVacancy = Effect.fn("SkillPlacementStore.probeLinkVacancy")(function* (
    input: {
      scopeKind: string;
      projectId: string | null;
      rootKind: string;
      leafKey: string;
      ownedRootId: string;
      linkOnly?: true;
    },
    self?: LinkCasDraft,
  ) {
    const { scopeKind, projectId, leafKey, ownedRootId } = input;
    if (
      (scopeKind === "project") !== (projectId !== null) ||
      !validOwnedRootId(ownedRootId) ||
      !isPortablePathSegment(leafKey) ||
      leafKey !== skillLeafKey(leafKey)
    )
      return yield* storeError("invalid-input");
    const other =
      self === undefined
        ? sql``
        : sql`
      AND NOT (p.placement_id = ${self.placementId} AND p.row_version = ${self.expectedRowVersion})
    `;
    const filter = input.linkOnly ? sql`AND p.mode = 'link' ${other}` : other;
    const [conflict] = yield* sql<{ reason: "target-conflict" | "physical-conflict" }>`
      SELECT 'target-conflict' AS reason, 1 AS priority WHERE EXISTS (
        SELECT 1 FROM skill_placements p WHERE p.intent = 'active' AND p.scope_kind = ${input.scopeKind}
          AND p.project_id IS ${input.projectId} AND p.root_kind = ${input.rootKind}
          AND p.leaf_key = ${input.leafKey} ${filter}
      ) UNION ALL
      SELECT 'physical-conflict', 2 WHERE EXISTS (
        SELECT 1 FROM skill_realizations r JOIN skill_placements p USING (placement_id)
        WHERE p.intent = 'active' AND r.owned_root_id = ${input.ownedRootId}
          AND r.leaf_key = ${input.leafKey} ${filter}
      )
      ORDER BY priority LIMIT 1
    `;
    if (conflict !== undefined) return yield* storeError(conflict.reason);
  });

  // Insert and restore share the same two-row write within their enclosing transaction.
  const insertLinkRows = Effect.fnUntraced(function* (
    draft: LinkForgetSnapshot,
    { placementId, expectedRowVersion, lastOperationId }: LinkCasDraft,
    entryIdentity: string | null,
    now: number,
  ) {
    const leafKey = skillLeafKey(draft.leaf);
    const [existing] = yield* sql`
      SELECT 1 FROM skill_placements WHERE placement_id = ${placementId}
    `;
    if (existing !== undefined) return yield* storeError("target-conflict");
    yield* probeLinkVacancy({ ...draft, leafKey });
    yield* sql`
      INSERT INTO skill_placements (${placementColumns}) VALUES (
        ${placementId}, ${draft.scopeKind}, ${draft.projectId}, NULL,
        ${draft.rootKind}, ${draft.leaf}, ${leafKey}, 'link', ${draft.packageId},
        ${draft.revisionId}, ${draft.componentId}, ${entryIdentity === null ? "unlinked" : "active"}, NULL,
        ${draft.materializedTreeDigest}, ${Number(draft.requiresClaudeAlias)}, ${expectedRowVersion + 1},
        ${draft.createdAt}, ${Math.max(draft.createdAt, now)}, ${lastOperationId}
      )
    `;
    yield* sql`
      INSERT INTO skill_realizations (${realizationColumns}) VALUES (
        ${placementId}, ${draft.realizationCheckoutKey}, 'neutral', ${draft.checkoutLocatorJson},
        ${draft.ownedRootId}, ${draft.leaf}, ${leafKey}, ${entryIdentity}, ${draft.literalTarget}, NULL,
        ${draft.revisionId}, ${entryIdentity === null ? "missing" : "present"}
      )
    `;
  });

  const insertLinkPlacement: SkillPlacementStoreShape["insertLinkPlacement"] = Effect.fn(
    "SkillPlacementStore.insertLinkPlacement",
  )(function* (draft, identity, lastOperationId) {
    yield* validateLinkDraft(draft);
    const placementId =
      draft.placementId ?? SkillPlacementId.make(NodeCrypto.randomBytes(16).toString("hex"));
    const entryIdentity = formatSkillEntryIdentity(identity);
    if (
      !isPlacementId(placementId) ||
      parseSkillEntryIdentity(entryIdentity) === null ||
      (lastOperationId !== null && !isOperationId(lastOperationId))
    ) {
      return yield* storeError("invalid-input", "Invalid Link placement receipt.");
    }
    const checkoutLocatorJson = yield* encodeSkillCheckoutWitnessJson(draft.checkoutLocator).pipe(
      withWitnessError,
    );
    const now = yield* Clock.currentTimeMillis;
    const cas = { placementId, expectedRowVersion: 0, lastOperationId };
    yield* durable(
      insertLinkRows({ ...draft, checkoutLocatorJson, createdAt: now }, cas, entryIdentity, now),
    );
    return placementId;
  });

  const writeLinkRealizations: SkillPlacementStoreShape["writeLinkRealizations"] = Effect.fn(
    "SkillPlacementStore.writeLinkRealizations",
  )(function* (placementId, expected, rows) {
    const [placement] = yield* sql<PlacementRow>`
      SELECT ${placementColumns} FROM skill_placements
      WHERE placement_id = ${placementId} AND mode = 'link'
        AND revision_id = ${expected.revisionId}
        AND materialized_tree_digest = ${expected.materializedTreeDigest}
    `;
    if (
      !placement ||
      (placement.intent !== "active" && rows.some((row) => row.observedState === "present"))
    )
      return yield* storeError("version-conflict");

    for (const row of rows) {
      const {
        checkoutKey,
        checkoutLocator,
        ownedRootId,
        revisionId,
        literalTarget,
        observedState,
      } = row;
      const identity =
        row.entryIdentity === null ? null : formatSkillEntryIdentity(row.entryIdentity);
      if (
        checkoutLocator.scope !== "worktree" ||
        checkoutLocator.projectId !== placement.project_id ||
        checkoutLocator.checkoutKey !== checkoutKey ||
        !validCheckoutKey(checkoutKey) ||
        !validOwnedRootId(ownedRootId) ||
        !isRevisionId(revisionId) ||
        !validLinkLiteral(literalTarget) ||
        (identity !== null && parseSkillEntryIdentity(identity) === null)
      )
        return yield* storeError("invalid-input");
      const locator = yield* encodeSkillCheckoutWitnessJson(checkoutLocator).pipe(withWitnessError);
      if (observedState === "present") {
        const [conflict] = yield* sql`
          SELECT 1 FROM skill_realizations r JOIN skill_placements p USING (placement_id)
          WHERE r.owned_root_id = ${ownedRootId} AND r.leaf_key = ${placement.leaf_key}
            AND ((p.placement_id != ${placementId} AND p.intent = 'active')
              OR (r.observed_state = 'present'
                AND (p.placement_id != ${placementId} OR r.checkout_key != ${checkoutKey})))
          LIMIT 1
        `;
        if (conflict) return yield* storeError("physical-conflict");
      }
      const [written] = yield* sql`
        INSERT INTO skill_realizations (${realizationColumns}) VALUES (
          ${placementId}, ${checkoutKey}, 'neutral', ${locator}, ${ownedRootId}, ${placement.leaf},
          ${placement.leaf_key}, ${identity}, ${literalTarget}, NULL, ${revisionId}, ${observedState}
        )
        ON CONFLICT(placement_id, checkout_key, alias_kind) DO UPDATE SET
          checkout_locator_json = excluded.checkout_locator_json, owned_root_id = excluded.owned_root_id,
          entry_identity = excluded.entry_identity, literal_target = excluded.literal_target,
          revision_id = excluded.revision_id, observed_state = excluded.observed_state
        WHERE json_extract(skill_realizations.checkout_locator_json, '$.scope') = 'worktree'
        RETURNING checkout_key
      `;
      if (!written) return yield* storeError("version-conflict");
    }
  }, sql.withTransaction);

  const transitionLinkPlacementCas: SkillPlacementStoreShape["transitionLinkPlacementCas"] =
    Effect.fn("SkillPlacementStore.transitionLinkPlacementCas")(function* (draft, transition) {
      const { placementId, expectedRowVersion, lastOperationId } = draft;
      const nextVersion = expectedRowVersion + 1;
      if (
        !isPlacementId(placementId) ||
        !Number.isSafeInteger(nextVersion) ||
        expectedRowVersion < 1 ||
        (lastOperationId !== null && !isOperationId(lastOperationId))
      ) {
        return yield* storeError("invalid-input", "Invalid Link compare-and-set draft.");
      }
      const now = yield* Clock.currentTimeMillis;
      yield* durable(
        Effect.gen(function* () {
          if (transition.kind === "restore") {
            const snapshot = transition.snapshot;
            yield* validateLinkDraft(snapshot);
            if (!Number.isSafeInteger(snapshot.createdAt) || snapshot.createdAt < 0) {
              return yield* storeError("invalid-input", "Invalid Link snapshot creation time.");
            }
            yield* decodeSkillCheckoutWitnessJson(snapshot.checkoutLocatorJson).pipe(
              withWitnessError,
            );
            return yield* insertLinkRows(snapshot, draft, null, now);
          }

          const key = sql`placement_id = ${placementId} AND mode = 'link' AND row_version = ${expectedRowVersion}`;
          const expectedIntent =
            transition.kind === "delete"
              ? transition.expectedIntent
              : { off: "active", missing: "unlinked", on: null }[transition.kind];
          const [row] =
            yield* sql<PlacementRow>`SELECT ${placementColumns} FROM skill_placements WHERE ${key}`;
          const [entry, duplicate] = yield* sql<RealizationRow>`
        SELECT ${realizationColumns} FROM skill_realizations WHERE placement_id = ${placementId}
          AND json_extract(checkout_locator_json, '$.scope') <> 'worktree'
        LIMIT 2
      `;
          if (
            row === undefined ||
            (expectedIntent !== null && row.intent !== expectedIntent) ||
            entry === undefined ||
            duplicate !== undefined ||
            entry.leaf_key !== row.leaf_key
          ) {
            return yield* storeError("version-conflict");
          }
          if (transition.kind === "delete") {
            const deleted =
              yield* sql`DELETE FROM skill_placements WHERE ${key} RETURNING placement_id`;
            if (deleted.length !== 1) return yield* storeError("version-conflict");
            return;
          }

          const next = transition.kind === "on" ? transition : null;
          const entryIdentity = next === null ? null : formatSkillEntryIdentity(next.entryIdentity);
          if (
            next !== null &&
            (!validLinkRevision(next) || parseSkillEntryIdentity(entryIdentity!) === null)
          ) {
            return yield* storeError("invalid-input", "Invalid Link transition receipt.");
          }
          if (transition.kind !== "off") {
            yield* probeLinkVacancy(
              {
                scopeKind: row.scope_kind,
                projectId: row.project_id,
                rootKind: row.root_kind,
                leafKey: row.leaf_key,
                ownedRootId: entry.owned_root_id,
              },
              draft,
            );
          }
          const updated = yield* sql`
        UPDATE skill_placements SET intent = ${transition.kind === "off" ? "unlinked" : "active"},
          package_id = ${next?.packageId ?? row.package_id},
          revision_id = ${next?.revisionId ?? row.revision_id},
          component_id = ${next?.componentId ?? row.component_id},
          materialized_tree_digest = ${next?.materializedTreeDigest ?? row.materialized_tree_digest},
          row_version = ${nextVersion}, updated_at = MAX(updated_at, ${now}), last_operation_id = ${lastOperationId}
        WHERE ${key} RETURNING placement_id
      `;
          const realized = yield* sql`
        UPDATE skill_realizations SET observed_state = ${next === null ? "missing" : "present"},
          entry_identity = ${entryIdentity}, literal_target = ${next?.literalTarget ?? entry.literal_target},
          revision_id = ${next?.revisionId ?? entry.revision_id}
        WHERE placement_id = ${placementId} AND checkout_key = ${entry.checkout_key} AND alias_kind = 'neutral'
        RETURNING placement_id
      `;
          if (updated.length !== 1 || realized.length !== 1)
            return yield* storeError("version-conflict");
        }),
      );
    });

  const probeSlotVacancy = Effect.fn("SkillPlacementStore.probeSlotVacancy")(function* (
    input: CheckFreshCopySlotInput,
  ): Effect.fn.Return<FreshCopySlotVacancy, SkillPlacementStoreError | SqlError.SqlError> {
    if (input.placementId !== undefined) {
      const [idMatch] = yield* sql<{ readonly placement_id: string }>`
        SELECT placement_id
        FROM skill_placements
        WHERE placement_id = ${input.placementId}
        LIMIT 1
      `;
      if (idMatch !== undefined) {
        if (!isPlacementId(idMatch.placement_id)) {
          return yield* storeError("corrupt-row", "Corrupt placement_id on primary key match.");
        }
        return { kind: "target-conflict", placementId: idMatch.placement_id };
      }
    }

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
      input.leafKey.length === 0 ||
      (input.placementId !== undefined && !isPlacementId(input.placementId))
    ) {
      return yield* storeError("invalid-input", "Invalid fresh Copy slot vacancy check input.");
    }
    return yield* probeSlotVacancy(input);
  });

  const validateCopyPlacementDraft: SkillPlacementStoreShape["validateCopyPlacementDraft"] =
    Effect.fn("SkillPlacementStore.validateCopyPlacementDraft")(function* (draft) {
      const normalizedLeaf = draft.leaf.normalize("NFC");
      const initialRowVersion = draft.initialRowVersion ?? 1;
      if (
        normalizedLeaf !== draft.leaf ||
        !isPortablePathSegment(normalizedLeaf) ||
        !Number.isSafeInteger(initialRowVersion) ||
        initialRowVersion < 1 ||
        (draft.scopeKind === "project") !== (draft.projectId !== null) ||
        (draft.scopeKind === "project") !== (draft.placementCheckoutKey !== null) ||
        (draft.placementCheckoutKey !== null && !validCheckoutKey(draft.placementCheckoutKey)) ||
        !validCheckoutKey(draft.realizationCheckoutKey) ||
        !validOwnedRootId(draft.ownedRootId) ||
        !isPackageId(draft.packageId) ||
        !isRevisionId(draft.revisionId) ||
        !isComponentId(draft.componentId) ||
        (draft.placementId !== undefined && !isPlacementId(draft.placementId))
      ) {
        return yield* storeError("invalid-input", "Invalid Copy placement draft.");
      }

      const checkoutLocatorJson = yield* encodeSkillCheckoutWitnessJson(draft.checkoutLocator).pipe(
        Effect.mapError((error) =>
          error.reason === "limit"
            ? storeError("limit", `Encoded checkout locator exceeds ${error.limitBytes} bytes.`)
            : storeError(
                "invalid-input",
                "Checkout locator failed schema validation.",
                error.cause,
              ),
        ),
      );

      return {
        placementId: draft.placementId,
        initialRowVersion,
        scopeKind: draft.scopeKind,
        projectId: draft.projectId,
        placementCheckoutKey: draft.placementCheckoutKey,
        realizationCheckoutKey: draft.realizationCheckoutKey,
        rootKind: draft.rootKind,
        leaf: normalizedLeaf,
        leafKey: skillLeafKey(normalizedLeaf),
        packageId: draft.packageId,
        revisionId: draft.revisionId,
        componentId: draft.componentId,
        ownedRootId: draft.ownedRootId,
        checkoutLocator: draft.checkoutLocator,
        checkoutLocatorJson,
      } satisfies ValidatedCopyPlacementDraft;
    });

  const insertCopyPlacement: SkillPlacementStoreShape["insertCopyPlacement"] = Effect.fn(
    "SkillPlacementStore.insertCopyPlacement",
  )(function* (draft, receipt) {
    if (
      !isDigest(receipt.installedFingerprint) ||
      !isDigest(receipt.treeFingerprint) ||
      (receipt.lastOperationId !== null && !isOperationId(receipt.lastOperationId))
    ) {
      return yield* storeError("invalid-input", "Invalid Copy placement receipt.");
    }

    const placementId =
      draft.placementId ?? SkillPlacementId.make(NodeCrypto.randomBytes(16).toString("hex"));
    const entryIdentityText = formatSkillEntryIdentity(receipt.entryIdentity);
    const now = yield* Clock.currentTimeMillis;

    yield* durable(
      Effect.gen(function* () {
        const vacancy = yield* probeSlotVacancy({
          scopeKind: draft.scopeKind,
          projectId: draft.projectId,
          checkoutKey: draft.placementCheckoutKey,
          rootKind: draft.rootKind,
          ownedRootId: draft.ownedRootId,
          leafKey: draft.leafKey,
          ...(draft.placementId === undefined ? {} : { placementId: draft.placementId }),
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
          INSERT INTO skill_placements (${placementColumns}) VALUES (
            ${placementId}, ${draft.scopeKind}, ${draft.projectId}, ${draft.placementCheckoutKey},
            ${draft.rootKind}, ${draft.leaf}, ${draft.leafKey}, 'copy', ${draft.packageId},
            ${draft.revisionId}, ${draft.componentId}, 'active', ${receipt.installedFingerprint},
            NULL, 0, ${draft.initialRowVersion}, ${now}, ${now}, ${receipt.lastOperationId}
          )
        `;

        yield* sql`
          INSERT INTO skill_realizations (${realizationColumns}) VALUES (
            ${placementId}, ${draft.realizationCheckoutKey}, 'neutral', ${draft.checkoutLocatorJson},
            ${draft.ownedRootId}, ${draft.leaf}, ${draft.leafKey}, ${entryIdentityText}, NULL,
            ${receipt.treeFingerprint}, ${draft.revisionId}, 'present'
          )
        `;
      }),
    );

    return {
      placement: {
        placementId,
        scopeKind: draft.scopeKind,
        projectId: draft.projectId,
        checkoutKey: draft.placementCheckoutKey,
        rootKind: draft.rootKind,
        leaf: draft.leaf,
        leafKey: draft.leafKey,
        mode: "copy",
        packageId: draft.packageId,
        revisionId: draft.revisionId,
        componentId: draft.componentId,
        intent: "active",
        installedFingerprint: receipt.installedFingerprint,
        materializedTreeDigest: null,
        requiresClaudeAlias: false,
        rowVersion: draft.initialRowVersion,
        createdAt: now,
        updatedAt: now,
        lastOperationId: receipt.lastOperationId,
      },
      realizations: [
        {
          placementId,
          checkoutKey: draft.realizationCheckoutKey,
          aliasKind: "neutral",
          checkoutLocator: draft.checkoutLocator,
          ownedRootId: draft.ownedRootId,
          leaf: draft.leaf,
          leafKey: draft.leafKey,
          entryIdentity: receipt.entryIdentity,
          literalTarget: null,
          treeFingerprint: receipt.treeFingerprint,
          revisionId: draft.revisionId,
          observedState: "present",
        },
      ],
    } satisfies SkillPlacementWithRealizations;
  });

  const validateCopyPlacementUpdateDraft: SkillPlacementStoreShape["validateCopyPlacementUpdateDraft"] =
    Effect.fn("SkillPlacementStore.validateCopyPlacementUpdateDraft")(function* (draft) {
      if (
        !isPlacementId(draft.placementId) ||
        !Number.isSafeInteger(draft.expectedRowVersion) ||
        draft.expectedRowVersion < 1 ||
        !validCheckoutKey(draft.realizationCheckoutKey) ||
        !validOwnedRootId(draft.expectedOwnedRootId) ||
        !isPackageId(draft.packageId) ||
        !isRevisionId(draft.revisionId) ||
        !isComponentId(draft.componentId)
      ) {
        return yield* storeError("invalid-input", "Invalid Copy placement update draft.");
      }
      return {
        placementId: draft.placementId,
        expectedRowVersion: draft.expectedRowVersion,
        realizationCheckoutKey: draft.realizationCheckoutKey,
        expectedOwnedRootId: draft.expectedOwnedRootId,
        expectedEntryIdentity: pickSkillTreeIdentity(draft.expectedEntryIdentity),
        packageId: draft.packageId,
        revisionId: draft.revisionId,
        componentId: draft.componentId,
      } satisfies ValidatedCopyPlacementUpdateDraft;
    });

  const validateCopyPlacementDeleteDraft: SkillPlacementStoreShape["validateCopyPlacementDeleteDraft"] =
    Effect.fn("SkillPlacementStore.validateCopyPlacementDeleteDraft")(function* (draft) {
      if (
        !isPlacementId(draft.placementId) ||
        !Number.isSafeInteger(draft.expectedRowVersion) ||
        draft.expectedRowVersion < 1 ||
        !validCheckoutKey(draft.realizationCheckoutKey) ||
        !validOwnedRootId(draft.expectedOwnedRootId)
      ) {
        return yield* storeError("invalid-input", "Invalid Copy placement delete draft.");
      }
      return {
        placementId: draft.placementId,
        expectedRowVersion: draft.expectedRowVersion,
        realizationCheckoutKey: draft.realizationCheckoutKey,
        expectedOwnedRootId: draft.expectedOwnedRootId,
        expectedEntryIdentity: pickSkillTreeIdentity(draft.expectedEntryIdentity),
      } satisfies ValidatedCopyPlacementDeleteDraft;
    });

  const verifyCopyRowForCas = Effect.fnUntraced(function* (input: {
    readonly placementId: SkillPlacementId;
    readonly expectedRowVersion: number;
    readonly realizationCheckoutKey: string;
    readonly expectedOwnedRootId: string;
    readonly expectedEntryIdentity: SkillTreeIdentity;
  }) {
    const [placementRow] = yield* sql<PlacementRow>`
      SELECT ${placementColumns}
      FROM skill_placements
      WHERE placement_id = ${input.placementId}
      LIMIT 1
    `;
    if (
      placementRow === undefined ||
      placementRow.mode !== "copy" ||
      placementRow.intent !== "active" ||
      placementRow.row_version !== input.expectedRowVersion
    ) {
      return yield* storeError(
        "version-conflict",
        `Copy placement ${input.placementId} no longer matches expected version ${input.expectedRowVersion}.`,
      );
    }

    const [realizationRow] = yield* sql<RealizationRow>`
      SELECT ${realizationColumns}
      FROM skill_realizations
      WHERE placement_id = ${input.placementId}
        AND checkout_key = ${input.realizationCheckoutKey}
        AND alias_kind = 'neutral'
      LIMIT 1
    `;
    const storedIdentity =
      realizationRow?.entry_identity == null
        ? null
        : parseSkillEntryIdentity(realizationRow.entry_identity);
    if (
      realizationRow === undefined ||
      realizationRow.observed_state !== "present" ||
      realizationRow.owned_root_id !== input.expectedOwnedRootId ||
      storedIdentity === null ||
      !sameIdentity(storedIdentity, input.expectedEntryIdentity)
    ) {
      return yield* storeError(
        "version-conflict",
        `Copy realization for placement ${input.placementId} no longer matches expected owned identity.`,
      );
    }

    return { placementRow, realizationRow };
  });

  const updateCopyPlacementCas: SkillPlacementStoreShape["updateCopyPlacementCas"] = Effect.fn(
    "SkillPlacementStore.updateCopyPlacementCas",
  )(function* (draft, receipt) {
    if (
      !isDigest(receipt.installedFingerprint) ||
      !isDigest(receipt.treeFingerprint) ||
      (receipt.lastOperationId !== null && !isOperationId(receipt.lastOperationId))
    ) {
      return yield* storeError("invalid-input", "Invalid Copy placement update receipt.");
    }

    const nextEntryIdentityText = formatSkillEntryIdentity(receipt.entryIdentity);
    const now = yield* Clock.currentTimeMillis;

    const updatedRows = yield* durable(
      Effect.gen(function* () {
        const { placementRow, realizationRow } = yield* verifyCopyRowForCas(draft);
        const nextRowVersion = draft.expectedRowVersion + 1;
        const nextUpdatedAt = Math.max(now, placementRow.created_at);

        yield* sql`
          UPDATE skill_placements
          SET package_id = ${draft.packageId},
              revision_id = ${draft.revisionId},
              component_id = ${draft.componentId},
              installed_fingerprint = ${receipt.installedFingerprint},
              row_version = ${nextRowVersion},
              updated_at = ${nextUpdatedAt},
              last_operation_id = ${receipt.lastOperationId}
          WHERE placement_id = ${draft.placementId}
            AND row_version = ${draft.expectedRowVersion}
        `;

        yield* sql`
          UPDATE skill_realizations
          SET entry_identity = ${nextEntryIdentityText},
              tree_fingerprint = ${receipt.treeFingerprint},
              revision_id = ${draft.revisionId},
              observed_state = 'present'
          WHERE placement_id = ${draft.placementId}
            AND checkout_key = ${draft.realizationCheckoutKey}
            AND alias_kind = 'neutral'
        `;

        return {
          placementRow: {
            ...placementRow,
            package_id: draft.packageId,
            revision_id: draft.revisionId,
            component_id: draft.componentId,
            installed_fingerprint: receipt.installedFingerprint,
            row_version: nextRowVersion,
            updated_at: nextUpdatedAt,
            last_operation_id: receipt.lastOperationId,
          } satisfies PlacementRow,
          realizationRow: {
            ...realizationRow,
            entry_identity: nextEntryIdentityText,
            tree_fingerprint: receipt.treeFingerprint,
            revision_id: draft.revisionId,
            observed_state: "present",
          } satisfies RealizationRow,
        };
      }),
    );

    const placement = yield* decodePlacementRow(updatedRows.placementRow);
    const realization = yield* decodeRealizationRow(updatedRows.realizationRow);
    return {
      placement,
      realizations: [realization],
    } satisfies SkillPlacementWithRealizations;
  });

  const deleteCopyPlacementCas: SkillPlacementStoreShape["deleteCopyPlacementCas"] = Effect.fn(
    "SkillPlacementStore.deleteCopyPlacementCas",
  )(function* (draft) {
    yield* durable(
      Effect.gen(function* () {
        yield* verifyCopyRowForCas(draft);
        yield* sql`
          DELETE FROM skill_realizations
          WHERE placement_id = ${draft.placementId}
            AND checkout_key = ${draft.realizationCheckoutKey}
            AND alias_kind = 'neutral'
        `;
        yield* sql`
          DELETE FROM skill_placements
          WHERE placement_id = ${draft.placementId}
            AND row_version = ${draft.expectedRowVersion}
        `;
      }),
    );
  });

  const retireProjectPlacements = Effect.fn("SkillPlacementStore.retireProjectPlacements")(
    function* (projectId: ProjectId, afterCommit?: Effect.Effect<void>) {
      if (Option.isNone(yield* Effect.serviceOption(sql.transactionService))) {
        return yield* storeError("invalid-input", "Project retirement requires a transaction.");
      }
      yield* sql`DELETE FROM skill_placements WHERE project_id = ${projectId}`;
      if (afterCommit !== undefined) yield* sql.afterCommit(afterCommit);
    },
  );

  const hydratePlacements = Effect.fn("SkillPlacementStore.hydratePlacements")(function* (
    placementRows: ReadonlyArray<PlacementRow>,
    checkoutKey?: string,
  ): Effect.fn.Return<
    ReadonlyArray<SkillPlacementWithRealizations>,
    SkillPlacementStoreError | SqlError.SqlError
  > {
    if (placementRows.length === 0) {
      return [];
    }
    const placementIds = placementRows.map((row) => row.placement_id);
    const realizationRows = yield* sql<RealizationRow>`
      SELECT ${realizationColumns}
      FROM skill_realizations
      WHERE ${sql.in("placement_id", placementIds)}
        ${checkoutKey === undefined ? sql`` : sql`AND checkout_key = ${checkoutKey}`}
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

  const selectPlacements = (clause: Statement.Fragment) =>
    sql<PlacementRow>`SELECT ${placementColumns} FROM skill_placements ${clause}`.pipe(
      Effect.flatMap(hydratePlacements),
    );

  const findPlacementById: SkillPlacementStoreShape["findPlacementById"] = Effect.fn(
    "SkillPlacementStore.findPlacementById",
  )(function* (placementId) {
    if (!isPlacementId(placementId)) {
      return yield* storeError("invalid-input", "Invalid placementId.");
    }
    const hydrated = yield* selectPlacements(sql`WHERE placement_id = ${placementId} LIMIT 1`);
    return Option.fromNullishOr(hydrated[0]);
  });

  const findPlacementByLastOperationId: SkillPlacementStoreShape["findPlacementByLastOperationId"] =
    Effect.fn("SkillPlacementStore.findPlacementByLastOperationId")(function* (opId) {
      if (!isOperationId(opId)) {
        return yield* storeError("invalid-input", "Invalid operationId.");
      }
      const hydrated = yield* selectPlacements(sql`WHERE last_operation_id = ${opId} LIMIT 1`);
      return Option.fromNullishOr(hydrated[0]);
    });

  const listActiveProjectLinks = Effect.fn("SkillPlacementStore.listActiveProjectLinks")(
    () =>
      selectPlacements(
        sql`WHERE mode = 'link' AND intent = 'active' AND scope_kind = 'project' ORDER BY placement_id LIMIT 65`,
      ),
    sql.withTransaction,
    NodeSqlite.readOnly,
  );

  const listPlacementsByProject: SkillPlacementStoreShape["listPlacementsByProject"] = Effect.fn(
    "SkillPlacementStore.listPlacementsByProject",
  )(function* (projectId) {
    if (!isProjectId(projectId)) {
      return yield* storeError("invalid-input", "Invalid projectId.");
    }
    return yield* selectPlacements(
      sql`WHERE project_id = ${projectId} ORDER BY placement_id LIMIT ${LIST_LIMIT}`,
    );
  });

  const listEnvironmentPlacements: SkillPlacementStoreShape["listEnvironmentPlacements"] =
    Effect.fn("SkillPlacementStore.listEnvironmentPlacements")(function* () {
      return yield* selectPlacements(
        sql`WHERE scope_kind = 'environment' ORDER BY placement_id LIMIT ${LIST_LIMIT}`,
      );
    });

  const listPlacementsForCheckout: SkillPlacementStoreShape["listPlacementsForCheckout"] =
    Effect.fn("SkillPlacementStore.listPlacementsForCheckout")(
      function* ({ projectId, checkoutKey }) {
        if (!validCheckoutKey(checkoutKey) || (projectId !== null && !isProjectId(projectId))) {
          return yield* storeError("invalid-input", "Invalid placement checkout.");
        }
        const scope =
          projectId === null
            ? sql`project_id IS NULL`
            : sql`project_id = ${projectId} AND (checkout_key = ${checkoutKey} OR checkout_key IS NULL)`;
        // The project index scan uses about 70,000 SQLite VM steps for 10,000 sibling placements.
        const rows = yield* sql<PlacementRow>`
          SELECT ${placementColumns} FROM skill_placements WHERE ${scope}
          ORDER BY placement_id LIMIT ${INVENTORY_LIST_LIMIT + 1}
        `;
        return {
          entries: yield* hydratePlacements(rows.slice(0, INVENTORY_LIST_LIMIT), checkoutKey),
          truncated: rows.length > INVENTORY_LIST_LIMIT,
        };
      },
      sql.withTransaction,
      NodeSqlite.readOnly,
    );

  return {
    insertLinkPlacement,
    writeLinkRealizations,
    transitionLinkPlacementCas,
    checkFreshCopySlotVacant,
    checkLinkVacant: probeLinkVacancy,
    validateCopyPlacementDraft,
    insertCopyPlacement,
    validateCopyPlacementUpdateDraft,
    updateCopyPlacementCas,
    validateCopyPlacementDeleteDraft,
    deleteCopyPlacementCas,
    retireProjectPlacements,
    findPlacementById,
    findPlacementByLastOperationId,
    listActiveProjectLinks,
    listPlacementsByProject,
    listEnvironmentPlacements,
    listPlacementsForCheckout,
  } satisfies SkillPlacementStoreShape;
});

export class SkillPlacementStore extends Context.Service<
  SkillPlacementStore,
  SkillPlacementStoreShape
>()("t3/skills/SkillPlacementStore") {
  static readonly layer = Layer.effect(SkillPlacementStore, make);
}
