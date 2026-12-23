import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as Excludes from "./GitSkillExcludes.ts";
import type { ProvedTarget } from "./SkillMutationTarget.ts";
import type * as Worker from "./SkillMutationWorker.ts";
import { skillLeafKey } from "./skillOperationClaims.ts";

type Exclusion = { readonly placementId?: string; readonly operationId?: string };
type Changes = { readonly add?: string; readonly drop?: string; readonly exclude?: Exclusion };
type RuleDependencies = {
  readonly sql: SqlClient.SqlClient;
  readonly worker: Pick<Worker.SkillMutationWorker["Service"], "observeLink">;
};

const wantedLinkLeaves = Effect.fn("skillLinkRules.wantedLinkLeaves")(function* (
  sql: SqlClient.SqlClient,
  commonDir: string,
  exclude?: Exclusion,
) {
  return yield* sql<{ kind: "row" | "claim" | "copy"; leaf: string }>`
    WITH active AS (
      SELECT op_id, plan_json, operation_kind IN ('install-link', 'unlink', 'relink', 'forget')
        OR COALESCE(json_extract(plan_json, '$.plan.mode'), '') = 'link' AS is_link
      FROM skill_operations WHERE status IN ('pending', 'repair-required')
        AND operation_kind <> 'setup' AND op_id IS NOT ${exclude?.operationId ?? null}
    ) SELECT 'row' AS kind, r.leaf FROM skill_placements p JOIN skill_realizations r USING (placement_id)
    WHERE p.mode = 'link' AND (
      (p.placement_id IS NOT ${exclude?.placementId ?? null} AND (p.intent = 'active' OR r.observed_state = 'present'))
      OR (p.placement_id = ${exclude?.placementId ?? null} AND r.observed_state = 'present'
        AND json_extract(r.checkout_locator_json, '$.scope') = 'worktree')
    )
      AND json_extract(r.checkout_locator_json, '$.git.commonDirPath') = ${commonDir}
    UNION
    SELECT 'claim', c.leaf_key FROM skill_operation_claims c
    WHERE c.leaf_key IS NOT NULL AND EXISTS (SELECT 1 FROM active a WHERE a.op_id = c.op_id AND a.is_link)
    UNION
    SELECT 'copy', '' WHERE EXISTS (
      SELECT 1 FROM active a WHERE NOT a.is_link AND COALESCE(json_extract(a.plan_json, '$.plan.witness.git.commonDirPath'),
          json_extract(a.plan_json, '$.witness.git.commonDirPath')) = ${commonDir}
    )
  `;
});

export const planLinkRules = Effect.fn("skillLinkRules.planLinkRules")(function* (
  deps: RuleDependencies,
  proof: ProvedTarget,
  input: Changes & { readonly inspectedLeaves: readonly string[] },
  observeDroppedLeaf = false,
) {
  const leaves = new Set<string>();
  if (proof.git.kind === "none")
    return { leaves, kept: false, hasActiveRepoCopyOp: false, readable: true };
  const rows = yield* wantedLinkLeaves(deps.sql, proof.git.commonDir.path, input.exclude).pipe(
    Effect.orElseSucceed(() => null),
  );
  const hasActiveRepoCopyOp = rows?.some(({ kind }) => kind === "copy") ?? false;
  const protectedKeys = new Set<string>();
  if (input.add !== undefined) leaves.add(input.add);
  for (const { kind, leaf } of rows ?? []) {
    if (kind === "row") leaves.add(leaf);
    if (kind === "claim") protectedKeys.add(leaf);
  }
  for (const leaf of leaves) protectedKeys.add(skillLeafKey(leaf));
  const dropKey = input.drop === undefined ? undefined : skillLeafKey(input.drop);
  for (const leaf of input.inspectedLeaves) {
    const key = skillLeafKey(leaf);
    if (rows === null || hasActiveRepoCopyOp || protectedKeys.has(key)) leaves.add(leaf);
    else if (!input.exclude || key !== dropKey || observeDroppedLeaf) {
      const observed = yield* deps.worker
        .observeLink({ ...proof, leaf })
        .pipe(Effect.orElseSucceed(() => null));
      if (!observed || observed.kind === "link" || observed.kind === "other") leaves.add(leaf);
    }
  }
  const kept =
    dropKey === undefined
      ? input.inspectedLeaves.some((leaf) => leaves.has(leaf))
      : [...leaves].some((leaf) => skillLeafKey(leaf) === dropKey);
  return { leaves, kept, hasActiveRepoCopyOp, readable: rows !== null };
});

/** @public Link steps and Copy maintenance call this while holding the executor permit. */
export const syncLinkRules = Effect.fn("skillLinkRules.syncLinkRules")(function* (
  deps: RuleDependencies & { readonly excludes: Excludes.GitSkillExcludes["Service"] },
  target: ProvedTarget,
  environmentId: EnvironmentId,
  input: Changes,
) {
  if (target.git.kind === "none") return { kept: false };
  const kept = input.drop !== undefined;
  const unavailable = { kept, reason: "git-exclude-unavailable" } as const;
  const repo = { target, environmentId };
  const inspected = yield* deps.excludes.inspect(repo).pipe(Effect.orElseSucceed(() => null));
  if (inspected?.status !== "ok") return unavailable;
  const inspectedLeaves = inspected.managedLeaves;
  const plan = yield* planLinkRules(deps, target, { ...input, inspectedLeaves }, true);
  const busy = { kept, reason: "git-exclude-busy" } as const;
  if (plan.hasActiveRepoCopyOp) return input.add === undefined ? { kept } : busy;
  if (!plan.readable) return unavailable;
  const outcome = yield* deps.excludes
    .sync({
      ...repo,
      rules: { managedLinkLeaves: [...plan.leaves], slotsInUse: true },
      verifyPaths: input.add === undefined ? [] : [`.agents/skills/${input.add}`],
      expectedPreimage: inspected,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (outcome?.status === "effective") return { kept: plan.kept };
  if (outcome?.status === "busy" || outcome?.status === "conflict") return busy;
  if (outcome?.status === "ineffective")
    return { kept: plan.kept, reason: "git-exclude-ineffective" as const };
  return unavailable;
});
