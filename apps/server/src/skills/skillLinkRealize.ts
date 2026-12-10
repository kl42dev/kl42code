import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type * as Ops from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Result from "effect/Result";

import type { CopyDependencies } from "./skillCopy.ts";
import { makeIsTrackedSkillName } from "./skillGitIndex.ts";
import { sameIdentity, type SkillTreeIdentity as TreeId } from "./skillIdentity.ts";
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
  const fs = yield* FileSystem.FileSystem;
  const checkoutKey = skillProjectCheckoutKey("worktree", checkoutPath);
  const proof = yield* Effect.result(targets.proveProjectCheckout(projectId, checkoutPath, leaf));
  if (Result.isFailure(proof)) {
    const { reason } = proof.failure;
    const stat = reason === "wrong-checkout" ? yield* Effect.result(fs.lstat(checkoutPath)) : null;
    const miss = !!stat && Result.isFailure(stat) && stat.failure.reason._tag === "NotFound";
    return { checkoutKey, reason, gone: reason === "checkout-fallback" || miss };
  }
  const target = proof.success;
  const { boundary, checkoutWitness: witness, git } = target;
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
  const repo = { repoRoot: boundary.path, gitDir: git.gitDir.path, commonDir: git.commonDir.path };
  const isTracked = yield* tracked(repo, `.agents/skills/${leaf}`);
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
    const { leaf, literalTarget, revisionId, realizations, priorLiteral } = link;
    const observed = yield* observeCheckoutLink(
      deps,
      projectId,
      checkoutPath,
      leaf,
      realizations,
      input.mode === "remove" ? undefined : environmentId,
    ).pipe(Effect.mapError(failure));
    const { checkoutKey, reason, gone, target, witness, before, recorded } = observed;
    const skip = (code = "link-unavailable") => skipped.push({ checkoutKey, reason: code });
    const add = (loc: Row["checkoutLocator"], ownedRootId: string, id: TreeId | null) =>
      rows.push({
        checkoutKey,
        checkoutLocator: loc,
        ownedRootId,
        revisionId,
        literalTarget,
        ...(id
          ? { observedState: "present", entryIdentity: id }
          : { observedState: "missing", entryIdentity: null }),
      });
    if (reason !== undefined || !target) {
      const removed =
        input.mode === "remove" && gone && realizations.find((r) => r.checkoutKey === checkoutKey);
      if (removed) add(removed.checkoutLocator, removed.ownedRootId, null);
      else skip(reason);
      continue;
    }
    const rootId = () =>
      skillPhysicalRootKey({ rootFamily: "neutral", boundaryIdentity: target.boundary.identity });
    if (input.mode === "remove") {
      if (!canRemoveCheckoutLink(before, recorded, literalTarget, priorLiteral)) {
        skip("target-occupied");
        continue;
      }
      if (before.kind === "link")
        yield* worker.removeLink(target, before).pipe(Effect.mapError(failure));
      if (recorded || before.kind === "link") add(witness, rootId(), null);
      continue;
    }
    if (before.kind === "link" && before.target === literalTarget) {
      add(witness, rootId(), before.identity);
      continue;
    }
    const mutation =
      before.kind === "absent"
        ? worker.placeLink(target, before, literalTarget)
        : before.kind === "link" &&
            input.mode === "update" &&
            matchesRecordedLink(before, recorded, priorLiteral)
          ? worker.replaceLink(target, before, literalTarget, input.operationId)
          : null;
    if (!mutation) {
      skip("target-occupied");
      continue;
    }
    const outcome = yield* Effect.result(mutation);
    if (Result.isFailure(outcome)) {
      if (outcome.failure.reason !== "unsupported")
        return yield* Effect.fail(failure(outcome.failure));
      skip("unsupported-platform");
      continue;
    }
    add(witness, rootId(), outcome.success.identity);
  }
  return { rows, skipped };
});
