import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type * as Ops from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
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
  markedOnly = false,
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
    (target.projectWideLink !== "t3-worktree" && (markedOnly || !recorded))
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
      input.mode === "ensure" && input.operationId === undefined,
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

export const realizeNewCheckout = Effect.fn("skillLinkRealize.realizeNewCheckout")(function* (
  deps: Deps & Pick<CopyDependencies, "executor">,
  environmentId: EnvironmentId,
  input: { readonly sourceCwd: string; readonly worktreePath: string },
) {
  const active = yield* deps.placementStore.listActiveProjectLinks();
  if (active.length === 0) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const realSource = yield* Effect.option(fs.realPath(input.sourceCwd));
  if (Option.isNone(realSource)) return;
  const matching = active.flatMap((entry) => {
    const registered = entry.realizations.find(
      ({ checkoutLocator }) =>
        checkoutLocator.scope !== "worktree" && checkoutLocator.boundaryPath === realSource.value,
    );
    return registered
      ? [{ placement: entry.placement, literalTarget: registered.literalTarget }]
      : [];
  });
  if (matching.length === 0) return;
  if (matching.length > 64)
    yield* Effect.logWarning("Worktree Link hook limited to 64 placements", {
      sourceCwd: realSource.value,
    });

  const result = yield* deps.executor.withMaintenancePermit(
    Effect.gen(function* () {
      let placed = 0;
      for (const { placement, literalTarget } of matching.slice(0, 64)) {
        const { placementId, projectId, materializedTreeDigest, componentId, revisionId, leaf } =
          placement;
        if (
          !projectId ||
          !materializedTreeDigest ||
          !componentId ||
          !revisionId ||
          !leaf ||
          !literalTarget
        )
          continue;
        yield* Effect.gen(function* () {
          const target = yield* Effect.option(fs.stat(literalTarget));
          if (Option.isNone(target) || target.value.type !== "Directory") return;
          const ready = yield* Effect.option(
            fs.readFileString(path.join(path.dirname(literalTarget), `.ready.${componentId}`)),
          );
          if (Option.isNone(ready) || ready.value !== `v1 ${materializedTreeDigest}\n`) return;

          // Apply can change this placement between discovery and permit acquisition.
          const current = yield* deps.placementStore.findPlacementById(placementId);
          if (
            Option.isNone(current) ||
            current.value.placement.intent !== "active" ||
            current.value.placement.rowVersion !== placement.rowVersion
          )
            return;
          const { rows } = yield* realizeCheckoutLinks(deps, {
            environmentId,
            projectId,
            checkoutPath: input.worktreePath,
            mode: "ensure",
            links: [{ leaf, revisionId, literalTarget, realizations: current.value.realizations }],
          });
          if (rows.length === 0) return;
          yield* deps.placementStore.writeLinkRealizations(
            placementId,
            { revisionId, materializedTreeDigest },
            rows,
          );
          placed++;
        }).pipe(
          Effect.catchCause(() =>
            Effect.logWarning("Worktree Link placement failed", { placementId }),
          ),
        );
      }
      return placed;
    }),
  );
  if (result.kind === "acquired" && result.value > 0)
    yield* Effect.logInfo(`hook placed ${result.value} links in ${input.worktreePath}`);
});
