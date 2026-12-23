// @effect-diagnostics-next-line nodeBuiltinImport:off -- Domain-separated SHA-256 digests for canonical Skills root claim keys.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type * as Target from "./SkillMutationTarget.ts";
import type * as Journal from "./SkillOperationJournal.ts";

/** @public Consumed by S2-C action planners (Setup, Copies, Links, Moves, Removes). */
export type SkillRootFamily = "neutral" | "claude";

const ALL_SKILL_ROOT_FAMILIES: ReadonlyArray<SkillRootFamily> = ["neutral", "claude"];

function sha256Hex(input: string): string {
  return NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");
}

/** @public Canonical checkout key for a resolved worktree boundary path. */
export function skillWorktreeCheckoutKey(canonicalCheckoutPath: string): string {
  return sha256Hex(JSON.stringify(canonicalCheckoutPath));
}

/** @public Builds all canonical root claim keys that can overlap a worktree checkout. */
export function buildMaintenanceRootKeys(input: {
  readonly projectId: ProjectId | null;
  readonly canonicalCheckoutPath: string | null;
  readonly boundaryIdentity: { readonly dev: bigint; readonly ino: bigint } | null;
}): {
  readonly logicalRootKeys: ReadonlyArray<string>;
  readonly physicalRootKeys: ReadonlyArray<string>;
} {
  const logicalRootKeys =
    input.projectId !== null && input.canonicalCheckoutPath !== null
      ? ALL_SKILL_ROOT_FAMILIES.map((rootFamily) =>
          skillLogicalRootKey({
            scope: "worktree",
            projectId: input.projectId,
            checkoutKey: skillWorktreeCheckoutKey(input.canonicalCheckoutPath!),
            rootFamily,
          }),
        )
      : [];
  const physicalRootKeys =
    input.boundaryIdentity !== null
      ? ALL_SKILL_ROOT_FAMILIES.map((rootFamily) =>
          skillPhysicalRootKey({
            boundaryIdentity: input.boundaryIdentity!,
            rootFamily,
          }),
        )
      : [];
  return { logicalRootKeys, physicalRootKeys };
}

/** @public Canonical NFC case-folded leaf key matching the journal's claim validation rule. */
export function skillLeafKey(leaf: string): string {
  return leaf.normalize("NFC").toLowerCase().normalize("NFC");
}

export function skillProjectCheckoutKey(kind: "registered" | "worktree", canonicalCwd: string) {
  return kind === "registered" ? "registered" : sha256Hex(JSON.stringify(canonicalCwd));
}

/** @public Canonical logical root claim key shared across Setup and leaf actions. */
export function skillLogicalRootKey(input: {
  readonly scope: "environment" | "registered" | "worktree";
  readonly projectId: ProjectId | null;
  readonly checkoutKey: string | null;
  readonly rootFamily: SkillRootFamily;
}): string {
  const hash = sha256Hex(
    JSON.stringify([
      "t3-skill-logical-root:v1",
      input.scope,
      input.projectId,
      input.checkoutKey,
      input.rootFamily,
    ]),
  );
  return `logical:v1:${input.rootFamily}:${hash}`;
}

/** @public Canonical physical root claim key shared across Setup and leaf actions. */
export function skillPhysicalRootKey(input: {
  readonly boundaryIdentity: { readonly dev: bigint; readonly ino: bigint };
  readonly rootFamily: SkillRootFamily;
}): string {
  return `physical:v1:${input.rootFamily}:dev:${input.boundaryIdentity.dev.toString()}:ino:${input.boundaryIdentity.ino.toString()}`;
}

/** @public Builds canonical claims for one or more root families and a leaf key (or null for root-wide claims). */
export function buildSkillRootClaims(input: {
  readonly scope: "environment" | "registered" | "worktree";
  readonly projectId: ProjectId | null;
  readonly checkoutKey: string | null;
  readonly boundaryIdentity: { readonly dev: bigint; readonly ino: bigint };
  readonly rootFamilies: ReadonlyArray<SkillRootFamily>;
  readonly leafKey: string | null;
}): ReadonlyArray<Journal.SkillOperationClaim> {
  return input.rootFamilies.map((rootFamily) => ({
    logicalRootKey: skillLogicalRootKey({
      scope: input.scope,
      projectId: input.projectId,
      checkoutKey: input.checkoutKey,
      rootFamily,
    }),
    physicalRootKey: skillPhysicalRootKey({
      boundaryIdentity: input.boundaryIdentity,
      rootFamily,
    }),
    leafKey: input.leafKey,
  }));
}

export function buildSetupClaims(
  proved: Target.ProvedSetupTarget,
  includeClaudeRoot: boolean,
): ReadonlyArray<Journal.SkillOperationClaim> {
  const rootFamilies: ReadonlyArray<SkillRootFamily> = includeClaudeRoot
    ? ["neutral", "claude"]
    : ["neutral"];
  return buildSkillRootClaims({
    scope: proved.scope,
    projectId: proved.projectId,
    checkoutKey: proved.checkoutKey,
    boundaryIdentity: proved.boundary.identity,
    rootFamilies,
    leafKey: null,
  });
}

/** @public Admission-boundary live project row check composed with any caller grant predicate. */
export function composeProjectLiveCheck(
  sql: SqlClient.SqlClient,
  projectId: ProjectId | null,
  expectedWorkspaceRoot: string | null,
  callerCheckLive?: Effect.Effect<boolean, SqlError.SqlError>,
): Effect.Effect<boolean, SqlError.SqlError> | undefined {
  if (projectId === null && callerCheckLive === undefined) {
    return undefined;
  }
  return Effect.gen(function* () {
    if (callerCheckLive !== undefined) {
      const callerLive = yield* callerCheckLive;
      if (!callerLive) {
        return false;
      }
    }
    if (projectId !== null) {
      const [row] = yield* sql<{ readonly workspaceRoot: string }>`
        SELECT workspace_root AS workspaceRoot
        FROM projection_projects
        WHERE project_id = ${projectId} AND deleted_at IS NULL
      `;
      if (row === undefined || row.workspaceRoot !== expectedWorkspaceRoot) {
        return false;
      }
    }
    return true;
  });
}
