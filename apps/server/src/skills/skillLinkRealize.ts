import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type * as Ops from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type { CopyDependencies } from "./skillCopy.ts";
import { makeIsTrackedSkillName } from "./skillGitIndex.ts";
import { sameIdentity } from "./skillIdentity.ts";
import { syncLinkRules } from "./skillLinkRules.ts";
import { skillPhysicalRootKey, skillProjectCheckoutKey } from "./skillOperationClaims.ts";
import type { SkillMutationWorkerError } from "./SkillMutationWorker.ts";
import type { SkillPlacementStoreShape, SkillRealizationRecord } from "./SkillPlacementStore.ts";
import type { LinkObservation } from "./skillTreeObservation.ts";

type Deps = Pick<CopyDependencies, "targets" | "placementStore" | "worker" | "excludes" | "sql">;
type Row = Parameters<SkillPlacementStoreShape["writeLinkRealizations"]>[2][number];
type Recorded = ReadonlyArray<SkillRealizationRecord>;
type Link = Pick<Row, "revisionId" | "literalTarget"> & {
  readonly leaf: string;
  readonly priorLiteral?: string | undefined;
  readonly realizations: Recorded;
};

export const observeCheckoutLink = Effect.fn("skillLinkRealize.observeCheckout")(function* (
  deps: Deps,
  projectId: ProjectId,
  checkoutPath: string,
  leaf: string,
  realizations: Recorded,
  addRuleFor?: EnvironmentId,
) {
  const { targets, worker } = deps;
  const checkoutKey = skillProjectCheckoutKey("worktree", checkoutPath);
  const proof = yield* Effect.result(targets.proveProjectCheckout(projectId, checkoutPath, leaf));
  if (Result.isFailure(proof)) return { checkoutKey, reason: proof.failure.reason };
  const target = proof.success;
  const { checkoutWitness: witness, git } = target;
  const recorded = realizations.find((row) => row.checkoutKey === checkoutKey);
  if (
    witness?.scope !== "worktree" ||
    witness.checkoutKey !== checkoutKey ||
    target.leaf !== leaf ||
    git.kind !== "owned" ||
    Result.isFailure(targets.proveLinkPreflight(target)) ||
    (target.projectWideLink !== "t3-worktree" && !recorded)
  )
    return { checkoutKey, reason: "link-unavailable" as const };
  const tracked = yield* makeIsTrackedSkillName;
  const isTracked = yield* tracked(
    {
      repoRoot: target.boundary.path,
      gitDir: git.gitDir.path,
      commonDir: git.commonDir.path,
    },
    `.agents/skills/${leaf}`,
  );
  const reason = isTracked
    ? ("tracked-managed-link" as const)
    : addRuleFor && (yield* syncLinkRules(deps, target, addRuleFor, { add: leaf })).reason;
  if (addRuleFor && reason) return { checkoutKey, reason };
  const before = yield* worker.observeLink(target);
  return { checkoutKey, target, witness, before, recorded, reason };
});

export const matchesRecordedLink = (
  before: LinkObservation,
  recorded?: SkillRealizationRecord,
  priorLiteral?: string,
) =>
  before.kind === "link" &&
  !!recorded?.entryIdentity &&
  (before.target === recorded.literalTarget || before.target === priorLiteral) &&
  sameIdentity(before.identity, recorded.entryIdentity);

export const canRemoveCheckoutLink = (
  before: LinkObservation,
  recorded: SkillRealizationRecord | undefined,
  literal?: string,
  priorLiteral?: string,
) =>
  before.kind === "absent" ||
  (before.kind === "link" &&
    (before.target === literal ||
      before.target === priorLiteral ||
      matchesRecordedLink(before, recorded)));

export const realizeCheckoutLinks = Effect.fn("skillLinkRealize.realizeCheckoutLinks")(function* (
  deps: Deps,
  input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly checkoutPath: string;
    readonly links: ReadonlyArray<Link>;
  } & (
    | { readonly mode: "ensure" | "remove"; readonly operationId?: Ops.SkillOperationId }
    | { readonly mode: "update"; readonly operationId: Ops.SkillOperationId }
  ),
) {
  const { worker } = deps;
  const { projectId, checkoutPath, environmentId } = input;
  const rows: Row[] = [];
  const skipped: { checkoutKey: string; reason: string }[] = [];
  const failure = (cause: SkillMutationWorkerError) => ({ cause, rows });
  for (const link of input.links) {
    const { leaf, literalTarget, revisionId } = link;
    const observed = yield* observeCheckoutLink(
      deps,
      projectId,
      checkoutPath,
      leaf,
      link.realizations,
      input.mode === "remove" ? undefined : environmentId,
    ).pipe(Effect.mapError(failure));
    const { checkoutKey, reason } = observed;
    if (reason !== undefined || !observed.target) {
      skipped.push({ checkoutKey, reason: reason ?? "link-unavailable" });
      continue;
    }
    const { target, witness, before, recorded } = observed;
    const row = {
      checkoutKey,
      checkoutLocator: witness,
      ownedRootId: skillPhysicalRootKey({
        rootFamily: "neutral",
        boundaryIdentity: target.boundary.identity,
      }),
      revisionId,
      literalTarget,
    };
    if (input.mode === "remove") {
      if (!canRemoveCheckoutLink(before, recorded, literalTarget, link.priorLiteral)) {
        skipped.push({ checkoutKey, reason: "target-occupied" });
        continue;
      }
      if (before.kind === "link")
        yield* worker.removeLink(target, before).pipe(Effect.mapError(failure));
      if (recorded || before.kind === "link")
        rows.push({ ...row, observedState: "missing", entryIdentity: null });
      continue;
    }
    const exact = before.kind === "link" && before.target === literalTarget;
    const mutation =
      before.kind === "absent"
        ? worker.placeLink(target, before, literalTarget)
        : before.kind === "link" &&
            input.mode === "update" &&
            matchesRecordedLink(before, recorded, link.priorLiteral)
          ? worker.replaceLink(target, before, literalTarget, input.operationId)
          : null;
    if (!exact && !mutation) {
      skipped.push({ checkoutKey, reason: "target-occupied" });
      continue;
    }
    const outcome = exact ? Result.succeed(before) : yield* Effect.result(mutation!);
    if (Result.isFailure(outcome)) {
      if (outcome.failure.reason !== "unsupported")
        return yield* Effect.fail(failure(outcome.failure));
      skipped.push({ checkoutKey, reason: "unsupported-platform" });
      continue;
    }
    rows.push({ ...row, observedState: "present", entryIdentity: outcome.success.identity });
  }
  return { rows, skipped };
});
