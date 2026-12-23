// @effect-diagnostics-next-line nodeBuiltinImport:off -- Allocate the placement ID before reserving its journal operation.
import * as NodeCrypto from "node:crypto";

import { EnvironmentId } from "@t3tools/contracts";
import * as Lib from "@t3tools/contracts/library";
import * as Ops from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { ServerConfig } from "../config.ts";
import type * as Materializer from "../library/LibraryMaterializer.ts";
import { sha256Digest } from "../library/libraryRevision.ts";
import { requireSkillMutationAuthority, type SkillMutationSession } from "./SkillMutationTarget.ts";
import type { SkillOperationSealedPlan as Sealed } from "./SkillOperationExecutor.ts";
import {
  decodeOperationEnvelope,
  type SkillJournalOperation as JournalOp,
  type SkillOperationObserver,
  SkillOperationExecutorError as ExecError,
} from "./SkillOperationObservation.ts";
import type { SkillOperationReviewEvidence } from "./SkillOperationReviews.ts";
import { SkillPlacementId, type LinkTransition } from "./SkillPlacementStore.ts";
import * as Checkout from "./skillCheckoutWitness.ts";
import * as Copy from "./skillCopy.ts";
import type { CopyUndoApplyInput, CopyUndoPreviewInput } from "./skillCopyUndo.ts";
import { makeIsInsideWorkTree, makeIsTrackedSkillName } from "./skillGitIndex.ts";
import { sameIdentity, type SkillTreeIdentity as TreeId } from "./skillIdentity.ts";
import * as Realize from "./skillLinkRealize.ts";
import { planLinkRules, syncLinkRules } from "./skillLinkRules.ts";
import * as Claims from "./skillOperationClaims.ts";
import { copyTarget, image, placementPreview } from "./skillPlacementPreview.ts";
import { linkImage, type LinkObservation } from "./skillTreeObservation.ts";

const forward = ["install-link", "update-link", "unlink", "relink", "forget"] as const;
const undoKinds = {
  "install-link": "unlink",
  "update-link": "update",
  unlink: "relink",
  relink: "unlink",
  forget: "forget",
} as const;
const actions = [...forward, ...forward.map((action) => `undo-${action}` as const)] as const;
type LinkKind = "install-link" | "update" | "unlink" | "relink" | "forget";
type LinkAction = Extract<Ops.SkillPlacementAction, { kind: LinkKind; mode?: "link" }>;
type Observed = Effect.Success<ReturnType<typeof Realize.observeCheckoutLink>>;
const { SkillCheckoutWitnessSchema: Witness, SkillSerializedIdentitySchema: Identity } = Checkout;
const { Struct, Literal, Literals, Union, optionalKey, String, Int, Boolean } = Schema;
const { SkillPlacementLibraryRef: Ref, SkillPlacementLeaf: Leaf } = Ops;
const refFields = {
  packageId: Lib.LibraryPackageId,
  revisionId: Lib.LibraryRevisionId,
  componentId: Lib.LibraryComponentId,
};
const readRef = Schema.decodeUnknownSync(Struct(refFields));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
const Revision = Struct({ ...refFields, treeDigest: Lib.LibraryContentDigest });
const LinkPlan = Struct({
  version: Literal(1),
  mode: Literal("link"),
  action: Literals(actions),
  environmentId: optionalKey(EnvironmentId),
  placementId: SkillPlacementId,
  expectedRowVersion: Int,
  leaf: Leaf,
  witness: Witness,
  before: Union([
    Struct({ kind: Literals(["absent", "other"]) }),
    Struct({ kind: Literal("link"), target: String, identity: Identity }),
    Struct({ kind: Literals(["file", "directory", "special"]), identity: Identity }),
  ]),
  plannedLiteral: String,
  revision: Revision,
  prior: optionalKey(Struct({ revision: Revision, literal: String })),
  forgetSnapshot: optionalKey(
    Struct({
      ...refFields,
      scopeKind: Literals(["environment", "project"]),
      projectId: Witness.fields.projectId,
      rootKind: Literal(".agents/skills"),
      ownedRootId: String,
      realizationCheckoutKey: String,
      leaf: Leaf,
      requiresClaudeAlias: Boolean,
      materializedTreeDigest: Lib.LibraryContentDigest,
      literalTarget: String,
      createdAt: Int,
      checkoutLocatorJson: String,
    }),
  ),
});
/** @public Undo and startup settlement read the same persisted Link plan. */
export const decodeLinkPlan = Schema.decodeUnknownOption(LinkPlan);
const undoFields = { opId: optionalKey(Ops.SkillOperationId), sqlOnly: optionalKey(Boolean) };
const Review = Struct({ action: Ops.SkillPlacementAction, ref: Ref, ...undoFields });
const decodeReview = Schema.decodeUnknownOption(Review);
const journalKind = (action: Ops.SkillPlacementAction) =>
  action.kind === "update" ? (`update-${action.mode}` as const) : action.kind;

type Deps = Pick<
  Copy.CopyDependencies,
  "targets" | "placementStore" | "worker" | "reviews" | "executor" | "sql" | "excludes" | "journal"
> & {
  readonly materializer: Materializer.LibraryMaterializer["Service"];
};
type PreviewInput = Pick<Copy.CopyInstallPreviewInput, "session" | "environmentId" | "canIssue"> & {
  readonly action: LinkAction;
};
const refuse = (reason: Ops.SkillOperationReason, correctiveAction?: string) =>
  Effect.fail({ reason, correctiveAction });
const vacancyReason = (e: Effect.Error<ReturnType<Deps["placementStore"]["checkLinkVacant"]>>) => {
  const reason = e._tag === "SkillPlacementStoreError" ? e.reason : null;
  return reason === "target-conflict" || reason === "physical-conflict" ? reason : "storage-error";
};
const sameRef = (a: Ops.SkillPlacementLibraryRef, b: Ops.SkillPlacementLibraryRef) =>
  a.revisionId === b.revisionId && a.packageId === b.packageId && a.componentId === b.componentId;
const settlementFailure = (
  e: Effect.Error<ReturnType<Deps["placementStore"]["insertLinkPlacement"]>>,
) => (e._tag === "SkillPlacementStoreError" ? Copy.mapPlacementSettlementFailure(e) : e);
const changed = (cause?: unknown) => new ExecError({ reason: "changed", cause });
const removing = (kind: LinkKind) => kind === "unlink" || kind === "forget";
const imageOf = ({ kind }: LinkObservation) => image(kind === "special" ? "other" : kind);

const inspect = Effect.fn("skillLink.inspect")(function* (
  deps: Deps,
  session: SkillMutationSession,
  action: LinkAction,
  sqlOnlyUndo = false,
  worktreeWitness?: Plan["witness"],
) {
  yield* requireSkillMutationAuthority(session);
  const checkout = action.kind === "relink" ? action.checkout : undefined;
  const { placementStore: store, targets, worker } = deps;
  const install = action.kind === "install-link";
  const lookup = store.findPlacementById;
  const found = install
    ? Option.none()
    : yield* lookup(action.placementId).pipe(Effect.catch(() => refuse("storage-error")));
  const existing = Option.getOrUndefined(found);
  const row = existing?.placement;
  const entry = existing?.realizations.find(
    ({ checkoutLocator }) => checkoutLocator.scope !== "worktree",
  );
  const literal = entry?.literalTarget;
  const treeDigest = row?.materializedTreeDigest;
  const managed = row?.mode === "link";
  if (!install && (!managed || !literal || !treeDigest))
    return yield* refuse("placement-unavailable");
  const oldRef = row && readRef(row);
  const dest = install ? action.destination : entry!.checkoutLocator.requested;
  const leaf = (install ? action.leaf : row!.leaf).normalize("NFC");
  let proved;
  if (checkout) {
    if (row?.projectId == null) return yield* refuse("link-unavailable");
    if (row.intent !== "active") return yield* refuse("placement-unavailable");
    const viaThread = yield* targets.proveDestination(session, checkout, leaf, {
      observeLink: true,
    });
    if (viaThread.checkoutWitness?.scope !== "worktree") return yield* refuse("link-unavailable");
    if (viaThread.projectId !== row.projectId) return yield* refuse("wrong-checkout");
    proved = yield* targets.proveProjectCheckout(row.projectId, viaThread.boundary.path, leaf);
    if (
      proved.checkoutWitness?.scope !== "worktree" ||
      proved.checkoutWitness.checkoutKey !== viaThread.checkoutWitness.checkoutKey
    )
      return yield* refuse("changed");
  } else if (worktreeWitness) {
    const { projectId, boundaryPath } = worktreeWitness;
    proved = yield* targets.proveProjectCheckout(projectId!, boundaryPath, leaf);
  } else {
    proved = yield* targets.proveDestination(session, dest, leaf, { observeLink: true });
  }
  const { checkoutWitness: witness, git } = proved;
  if (!witness || (witness.scope === "worktree" && !checkout && !worktreeWitness))
    return yield* refuse("link-unavailable");
  const recorded =
    worktreeWitness ?? (witness.scope === "worktree" ? undefined : entry?.checkoutLocator);
  if (recorded && !Checkout.sameSkillCheckoutWitness(recorded, witness))
    return yield* refuse("changed");
  if (recorded && proved.leaf !== leaf) return yield* refuse("changed");
  if (!sqlOnlyUndo && !removing(action.kind)) {
    const preflight = targets.proveLinkPreflight(proved);
    if (Result.isFailure(preflight)) return yield* refuse(preflight.failure.reason, "Use Copy");
    if (git.kind === "none") {
      const inside = yield* makeIsInsideWorkTree;
      if (yield* inside(proved.parent.path))
        return yield* refuse("link-requires-owned-git", "Use Copy");
    } else {
      const tracked = yield* makeIsTrackedSkillName;
      const name = `.agents/skills/${leaf}`;
      const location = {
        repoRoot: proved.boundary.path,
        gitDir: git.gitDir.path,
        commonDir: git.commonDir.path,
      };
      if (yield* tracked(location, name))
        return yield* refuse("tracked-managed-link", `git rm --cached ${name}`);
    }
  }
  const before = yield* worker.observeLink(proved).pipe(Effect.catch(() => refuse("unreadable")));
  const expectedRowVersion = row?.rowVersion ?? 0;
  const location = locationFor(witness, leaf);
  const { kind } = action;
  const absent = before.kind === "absent";
  const current = proved.entry;
  const symlink = current.kind === "present" && current.type === "SymbolicLink";
  const targetRealization = existing?.realizations.find(
    (r) => r.checkoutKey === witness.checkoutKey,
  );
  const exact = before.kind === "link" && before.target === literal;
  const id = (checkout || worktreeWitness ? targetRealization : entry)?.entryIdentity;
  const matches = exact && (!id || sameIdentity(id, before.identity));
  const present =
    targetRealization?.observedState === "present" &&
    targetRealization.revisionId === row?.revisionId &&
    targetRealization.literalTarget === literal;
  const vacant = install || kind === "relink";
  const realizations =
    existing?.realizations.filter(({ checkoutLocator }) => checkoutLocator.scope === "worktree") ??
    [];
  if (
    kind === "forget" &&
    existing?.realizations.some(({ observedState }) => observedState === "present")
  )
    return yield* refuse("target-occupied", "Unlink first");
  if (kind === "forget" && (row?.intent !== "unlinked" || symlink || before.kind === "link"))
    return yield* refuse(
      "target-occupied",
      row?.intent === "unlinked" ? `Remove .agents/skills/${leaf}` : "Unlink first",
    );
  if (kind === "update" || kind === "unlink") {
    if (row?.intent !== "active") return yield* refuse("placement-unavailable");
    if (worktreeWitness && !present) return yield* refuse("changed");
    if (!matches && !(kind === "unlink" && absent)) return yield* refuse("target-occupied");
  }
  if (vacant) {
    if (checkout && matches && present) return yield* refuse("already-current");
    const replaceable =
      checkout && (exact || Realize.matchesRecordedLink(before, targetRealization));
    if (!absent && !replaceable && !(install && sqlOnlyUndo))
      return yield* refuse("target-occupied");
    if (!checkout && row?.intent === "active" && entry?.observedState !== "missing")
      return yield* refuse("placement-unavailable");
    const slot = { ...location, leafKey: Claims.skillLeafKey(leaf) };
    yield* store
      .checkLinkVacant(slot, row && { ...row, expectedRowVersion })
      .pipe(Effect.catch((e) => refuse(vacancyReason(e))));
  }
  const ref = install || kind === "update" ? action.source : oldRef!;
  if (kind === "update" && sameRef(ref, oldRef!)) return yield* refuse("already-current");
  const checkouts = [];
  const walkProject = witness.scope !== "worktree" && !sqlOnlyUndo && kind !== "forget";
  if (walkProject && proved.projectId !== null && git.kind === "owned") {
    const listed = yield* targets.listProjectWorktrees(proved.projectId);
    if (listed === "exhausted") return yield* refuse("limit");
    const paths = new Set([...listed, ...realizations.map((r) => r.checkoutLocator.boundaryPath)]);
    paths.delete(proved.boundary.path);
    if (paths.size > 63) return yield* refuse("limit");
    for (const checkoutPath of paths) {
      const checkoutKey = Claims.skillProjectCheckoutKey("worktree", checkoutPath);
      const observed = yield* Realize.observeCheckoutLink(
        deps,
        proved.projectId,
        checkoutPath,
        leaf,
        realizations,
      ).pipe(
        Effect.orElseSucceed((): Observed => ({ checkoutKey, reason: "unreadable", gone: false })),
      );
      checkouts.push({ ...observed, checkoutPath });
    }
    checkouts.sort((a, b) => a.checkoutKey.localeCompare(b.checkoutKey));
  }
  const checkoutEvidence = checkouts.map(({ checkoutKey, before, reason, witness }) => [
    checkoutKey,
    before ? linkImage(before) : null,
    before && "identity" in before ? Checkout.serializeSkillIdentity(before.identity) : null,
    reason ?? null,
    witness ?? null,
  ]);
  const evidence = [
    witness,
    leaf,
    expectedRowVersion,
    linkImage(before),
    ref,
    checkoutEvidence,
  ] as const;
  const version = sha256Digest(encodeJson(evidence)).slice(7);
  const prior = oldRef && { revision: { ...oldRef, treeDigest: treeDigest! }, literal: literal! };
  return { proved, witness, before, prior, location, ref, version, row, checkouts, realizations };
});

const inspectUndo = Effect.fn("skillLink.inspectUndo")(function* (
  deps: Deps,
  session: SkillMutationSession,
  opId: Ops.SkillOperationId,
) {
  yield* requireSkillMutationAuthority(session);
  const fail = () => refuse("undo-unavailable");
  const { journal, placementStore: store } = deps;
  const { operation } = yield* journal.readUndo(opId, "filesystem").pipe(Effect.catch(fail));
  if (operation.undoOfOpId !== null) return yield* fail();
  if (operation.undoneByOpId !== null) return yield* refuse("already-undone");
  const envelope = Option.getOrUndefined(decodeOperationEnvelope(operation.planJson));
  const original = readPlan(envelope?.plan);
  if (!original || envelope?.direction !== "forward") return yield* fail();
  const kind = undoKinds[original.action as keyof typeof undoKinds];
  if (!kind) return yield* fail();
  const { placementId, witness, leaf, plannedLiteral, prior, revision } = original;
  if (kind === "update" ? !prior : kind === "forget" && !original.forgetSnapshot)
    return yield* fail();
  const worktree = witness.scope === "worktree";
  if (witness.requested.kind === "checkout" || (worktree && original.action !== "relink"))
    return yield* fail();
  const action: LinkAction =
    kind === "forget"
      ? { kind: "install-link", destination: witness.requested, leaf, source: readRef(revision) }
      : kind === "update"
        ? { kind, mode: "link", placementId, source: readRef(prior!.revision) }
        : { kind, placementId };
  const sqlOnly = kind === "forget" || (kind === "relink" && original.before.kind !== "link");
  const live = yield* inspect(deps, session, action, sqlOnly, worktree ? witness : undefined).pipe(
    Effect.catch(fail),
  );
  const { row, before, proved } = live;
  const matchesIdentity = Checkout.matchesSerializedSkillIdentity;
  if (proved.targetIdentity !== operation.targetIdentity || proved.leaf !== leaf)
    return yield* fail();
  if (!Checkout.sameSkillCheckoutWitness(witness, live.witness)) return yield* fail();
  const undoAction = `undo-${original.action as keyof typeof undoKinds}` as const;
  const result = { ...live, action, original, originalId: opId, undoAction, kind, sqlOnly };
  if (kind === "forget") {
    const found = yield* store.findPlacementById(placementId).pipe(Effect.catch(fail));
    // Forget's step preimage is the shallow link image of the recorded entry.
    if (Option.isSome(found) || linkImage(before) !== operation.steps[0]?.preimage)
      return yield* fail();
    const recorded = original.before;
    if ("identity" in before && "identity" in recorded) {
      if (!matchesIdentity(before.identity, recorded.identity)) return yield* fail();
    }
    return result;
  }
  if (
    !row ||
    (!worktree &&
      (row.lastOperationId !== opId || row.rowVersion !== original.expectedRowVersion + 1))
  )
    return yield* fail();
  if (!sameRef(readRef(row), revision) || row.materializedTreeDigest !== revision.treeDigest)
    return yield* fail();
  if (live.prior?.literal !== plannedLiteral) return yield* fail();
  if (kind === "relink")
    return row.intent === "unlinked" && before.kind === "absent" ? result : yield* fail();
  const receipt = operation.steps[0]?.receipt;
  if (row.intent !== "active" || before.kind !== "link" || before.target !== plannedLiteral)
    return yield* fail();
  if (receipt?.kind !== "link") return yield* fail();
  if (!matchesIdentity(before.identity, receipt.identity)) return yield* fail();
  return result;
});

const previewKeepsRule = Effect.fn("skillLink.previewKeepsRule")(function* (
  deps: Deps,
  live: Effect.Success<ReturnType<typeof inspect>>,
  args: Parameters<typeof planLinkRules>[2],
) {
  const { proved, realizations, checkouts, row, prior } = live;
  const rules = yield* planLinkRules(deps, proved, args);
  if (!rules.kept || !rules.readable || rules.hasActiveRepoCopyOp || proved.git.kind !== "owned")
    return rules.kept;
  const present = realizations.filter(({ observedState }) => observedState === "present");
  if (
    present.length === 0 ||
    !present.every(({ checkoutKey }) =>
      checkouts.some(
        (seen) =>
          seen.checkoutKey === checkoutKey &&
          (("gone" in seen && seen.gone) ||
            (!seen.reason &&
              seen.before &&
              Realize.canRemoveCheckoutLink(seen.before, seen.recorded, prior?.literal))),
      ),
    )
  )
    return true;
  // The shared rule planner sees today's rows. Check the remaining users after these rows become missing.
  const key = Claims.skillLeafKey(proved.leaf);
  const others = yield* deps.sql`
    SELECT 1 FROM skill_realizations r JOIN skill_placements p USING (placement_id)
    WHERE p.mode = 'link' AND p.placement_id != ${row!.placementId} AND r.leaf_key = ${key}
      AND (p.intent = 'active' OR r.observed_state = 'present')
      AND json_extract(r.checkout_locator_json, '$.git.commonDirPath') = ${proved.git.commonDir.path}
    UNION ALL
    SELECT 1 FROM skill_operation_claims c JOIN skill_operations o USING (op_id)
    WHERE c.leaf_key = ${key} AND o.status IN ('pending', 'repair-required')
      AND o.operation_kind <> 'setup'
      AND (o.operation_kind IN ('install-link', 'unlink', 'relink', 'forget')
        OR json_extract(o.plan_json, '$.plan.mode') = 'link')
    LIMIT 1
  `.pipe(Effect.orElseSucceed(() => [null]));
  return others.length > 0;
});

const preview = Effect.fn("skillLink.preview")(
  function* (deps: Deps, input: PreviewInput | CopyUndoPreviewInput) {
    const { environmentId } = input;
    const undo = "opId" in input ? yield* inspectUndo(deps, input.session, input.opId) : undefined;
    const action = "action" in input ? input.action : undo!.action;
    const live = undo ?? (yield* inspect(deps, input.session, action));
    const { proved, witness, before, ref, version, row, checkouts, prior } = live;
    const kind = undo?.kind ?? action.kind;
    const drop = removing(kind);
    const owned = !undo?.sqlOnly && proved.git.kind === "owned";
    let gitEffect: Ops.SkillOperationTargetPreview["gitEffect"] = owned ? "protected-link" : "none";
    if (owned && drop) {
      const repo = { target: proved, environmentId };
      const seen = yield* deps.excludes.inspect(repo).pipe(Effect.orElseSucceed(() => null));
      const exclude = witness.scope === "worktree" ? {} : { placementId: row!.placementId };
      if (seen?.status === "ok") {
        const args = { inspectedLeaves: seen.managedLeaves, drop: proved.leaf, exclude };
        if (!(yield* previewKeepsRule(deps, live, args))) gitEffect = "leaf-rule-removal";
      }
    }
    const fs = yield* FileSystem.FileSystem;
    const aliasPath = `${proved.boundary.path}/.claude/skills`;
    const alias = yield* proved.projectId === null
      ? Effect.succeed("../.agents/skills")
      : fs.readLink(aliasPath).pipe(Effect.orElseSucceed(() => ""));
    const pre = imageOf(before);
    const added = { ...image("link"), revisionId: ref.revisionId };
    const after = undo?.sqlOnly || kind === "forget" ? pre : drop ? image("absent") : added;
    const reason = alias === "../.agents/skills" ? {} : { reason: "claude-alias-missing" as const };
    const targets = [{ ...copyTarget(proved, pre, after), gitEffect, ...reason }];
    for (const checkout of checkouts) {
      const { target, before, recorded } = checkout;
      if (!target || !before) continue;
      const applicable =
        !checkout.reason &&
        (drop
          ? Realize.canRemoveCheckoutLink(before, recorded, prior?.literal)
          : before.kind === "absent" ||
            (kind === "update" && Realize.matchesRecordedLink(before, recorded, prior?.literal)));
      targets.push({
        ...copyTarget(target, imageOf(before), applicable ? after : imageOf(before)),
        gitEffect,
      });
    }
    const summary =
      kind === "update"
        ? ({ kind, mode: "link" } as const)
        : { kind: undo && witness.scope === "worktree" ? "relink" : kind };
    const direction = undo ? "undo" : "forward";
    const toWire = placementPreview({ action: summary, direction, targets });
    const metadata = { action, ref, ...(undo && { opId: undo.originalId, sqlOnly: undo.sqlOnly }) };
    const evidence = { targetIdentity: proved.targetIdentity, version, metadata };
    const review = yield* deps.reviews.issue({
      ...input.session,
      environmentId,
      canIssue: input.canIssue,
      preview: toWire,
      action: undo?.undoAction ?? journalKind(action),
      operationClass: "filesystem",
      evidence,
    });
    return { status: "ready" as const, reviewId: review.reviewId, wirePreview: toWire(review) };
  },
  Effect.catch((error) =>
    Effect.succeed({
      status: "refused" as const,
      reason: error.reason,
      ...("correctiveAction" in error && { correctiveAction: error.correctiveAction }),
    }),
  ),
);

/** @public Published with the Link facade in Slice F. */
export const previewLink = (deps: Deps, input: PreviewInput) => preview(deps, input);
/** @public Published with the Link facade in Slice F. */
export const previewLinkUndo = (deps: Deps, input: CopyUndoPreviewInput) => preview(deps, input);

type Plan = typeof LinkPlan.Type;
type StoreDeps = Pick<Deps, "placementStore" | "targets" | "worker" | "sql" | "excludes">;
const locationFor = (witness: Plan["witness"], leaf: string) => {
  const { projectId, rootKind, checkoutKey } = witness;
  const boundaryIdentity = Checkout.parseSkillIdentity(witness.boundaryIdentity);
  const scopeKind = witness.scope === "environment" ? "environment" : "project";
  const ownedRootId = Claims.skillPhysicalRootKey({ rootFamily: "neutral", boundaryIdentity });
  const realizationCheckoutKey = checkoutKey ?? "environment";
  return { scopeKind, projectId, rootKind, leaf, ownedRootId, realizationCheckoutKey } as const;
};
type Store = StoreDeps["placementStore"];
type OpId = Ops.SkillOperationId;
const removesLink = (action: Plan["action"]) =>
  action === "unlink" || action === "undo-install-link" || action === "undo-relink";
const writeLink = Effect.fn("skillLink.write")((
  store: Store,
  plan: Plan,
  id: OpId,
  entry?: TreeId,
) => {
  const { action, placementId, expectedRowVersion, witness, leaf, plannedLiteral } = plan;
  const { treeDigest: materializedTreeDigest, ...source } = plan.revision;
  const draft = { ...source, materializedTreeDigest, literalTarget: plannedLiteral };
  const loc = { ...locationFor(witness, leaf), checkoutLocator: witness };
  if (witness.scope === "worktree")
    return store
      .writeLinkRealizations(placementId, draft, [
        {
          checkoutKey: loc.realizationCheckoutKey,
          checkoutLocator: witness,
          ownedRootId: loc.ownedRootId,
          revisionId: source.revisionId,
          literalTarget: plannedLiteral,
          ...(removesLink(action) || !entry
            ? { observedState: "missing", entryIdentity: null }
            : { observedState: "present", entryIdentity: entry }),
        },
      ])
      .pipe(Effect.mapError(settlementFailure));
  const requiresClaudeAlias = witness.projectId !== null;
  const install = { ...draft, ...loc, placementId, requiresClaudeAlias };
  const key = { placementId, expectedRowVersion, lastOperationId: id };
  const intent = action === "forget" ? "unlinked" : "active";
  const transition: LinkTransition =
    action === "undo-forget"
      ? { kind: "restore", snapshot: plan.forgetSnapshot! }
      : action === "forget" || action === "undo-install-link"
        ? { kind: "delete", expectedIntent: intent }
        : removesLink(action)
          ? { kind: "off" }
          : action === "undo-unlink" && !entry
            ? { kind: "missing" }
            : { ...draft, kind: "on", entryIdentity: entry! };
  const insert = action === "install-link";
  const write = insert
    ? store.insertLinkPlacement(install, entry!, id)
    : store.transitionLinkPlacementCas(key, transition);
  return write.pipe(Effect.mapError(settlementFailure), Effect.asVoid);
});
const readPlan = (json: unknown) => Option.getOrUndefined(decodeLinkPlan(json));
const metadataImage = "recorded-link-metadata";
const unrecordedImage = "unrecorded-link";
const sqlOnly = (op: JournalOp) => op.steps[0]?.postimage === metadataImage;
type LinkObserverDeps = StoreDeps & { readonly stateDir: string | null; readonly path: Path.Path };

/** @public Registered by Slice F for startup and shared with live settlement. */
export function makeLinkObserver(deps: LinkObserverDeps): SkillOperationObserver {
  const { worker, targets, path, stateDir, placementStore } = deps;
  const root = stateDir && path.join(stateDir, "library", "materialized", "v1") + path.sep;
  const prove = ({ targetIdentity }: JournalOp, { witness, leaf }: Plan) =>
    targets.proveDestinationRecovery(witness, targetIdentity, leaf);
  const settle = Effect.fn("skillLink.selfSettle")(function* (op: JournalOp, plan: Plan) {
    const { environmentId, action, leaf, plannedLiteral: literal, placementId } = plan;
    if (sqlOnly(op)) return yield* changed();
    const proof = yield* prove(op, plan).pipe(Effect.mapError(changed));
    if (proof.leaf !== leaf) return yield* changed();
    const seen = yield* worker.observeLink(proof).pipe(Effect.mapError(changed));
    const observedIdentity = seen.kind === "link" ? seen.identity : undefined;
    const commit = writeLink(placementStore, plan, op.opId, observedIdentity).pipe(
      Effect.mapError((e) => (e._tag === "SqlError" ? e : changed(e))),
    );
    if (!removesLink(action)) {
      const inside = root && literal.startsWith(root) && path.resolve(literal) === literal;
      if (!inside || seen.kind !== "link" || seen.target !== literal) return yield* changed();
      if (op.steps[0]?.preimage === unrecordedImage && environmentId) {
        const { reason } = yield* syncLinkRules(deps, proof, environmentId, { add: leaf });
        if (reason) return yield* changed();
      }
      const identity = Checkout.serializeSkillIdentity(seen.identity);
      const literalDigest = sha256Digest(literal);
      return { receipt: { version: 1, kind: "link", identity, literalDigest } as const, commit };
    }
    if (seen.kind !== "absent") return yield* changed();
    const exclude =
      plan.witness.scope === "worktree"
        ? { operationId: op.opId }
        : { placementId, operationId: op.opId };
    const drop = { drop: leaf, exclude };
    const kept = !environmentId || (yield* syncLinkRules(deps, proof, environmentId, drop)).kept;
    const finishTargets = [{ ordinal: 0, status: "applied", reason: "ignore-rule-kept" }] as const;
    const finishDetails = { version: 1 as const, targets: finishTargets };
    return kept ? { commit, finishDetails } : { commit };
  });
  return {
    allowZeroTargets: sqlOnly,
    proveTargets: (op, json) => {
      const plan = readPlan(json);
      if (!plan || sqlOnly(op)) return Effect.succeed(plan ? [] : null);
      return Effect.map(prove(op, plan), (proof) => [proof]);
    },
    observeSteps: Effect.fn("skillLink.observe")(function* (op, [first], json) {
      const plan = readPlan(json);
      if (!plan) return null;
      const step = op.steps[0]!;
      if (sqlOnly(op) && step.state === "pending") return [step.preimage];
      const proof = first && "leaf" in first ? first : yield* prove(op, plan);
      const seen = linkImage(yield* worker.observeLink(proof));
      return [sqlOnly(op) && seen === step.preimage ? metadataImage : seen];
    }),
    selfSettle: (_op, json) => {
      const plan = readPlan(json);
      return plan && { settle: (op) => settle(op, plan) };
    },
  };
}

/** @public Shared startup inspector for the two Update modes. */
export function makeLinkOrCopyUpdateObserver(
  copy: SkillOperationObserver,
  link: SkillOperationObserver,
): SkillOperationObserver {
  const select = (plan: Schema.Json) => (readPlan(plan) ? link : copy);
  return {
    proveTargets: (op, plan) => select(plan).proveTargets(op, plan),
    expectedLiveSlots: (op, p) => select(p).expectedLiveSlots?.(op, p) ?? [],
    allowZeroTargets: (op, p) => select(p).allowZeroTargets?.(op, p) ?? false,
    observeSteps: (op, targets, p) => select(p).observeSteps(op, targets, p),
    isSafePartialPrefix: (op, done, p) => select(p).isSafePartialPrefix?.(op, done, p) ?? false,
    buildFinishDetails: (op, ...args) => {
      const plan = Option.getOrUndefined(decodeOperationEnvelope(op.planJson))?.plan ?? null;
      return select(plan).buildFinishDetails?.(op, ...args);
    },
    selfSettle: (op, p) => select(p).selfSettle?.(op, p),
  };
}

const seal = Effect.fn("skillLink.seal")(function* (
  deps: Deps,
  input: Copy.CopyInstallApplyInput,
  evidence: SkillOperationReviewEvidence,
  action: LinkAction,
  materialized: Materializer.LibraryMaterializedSkill | undefined,
  linkObserver: SkillOperationObserver,
  undoOfOpId?: OpId,
): Effect.fn.Return<Sealed, ExecError, Effect.Services<ReturnType<typeof inspect>>> {
  const undone = undoOfOpId ? inspectUndo(deps, input.session, undoOfOpId) : Effect.undefined;
  const undo = yield* undone.pipe(Effect.mapError(changed));
  const inspectResult = inspect(deps, input.session, action).pipe(Effect.mapError(changed));
  const { proved, witness, before, prior, location, version, row, checkouts, realizations } =
    undo ?? (yield* inspectResult);
  const original = undo?.original;
  const { targetIdentity, projectId } = proved;
  if (version !== evidence.version || targetIdentity !== evidence.targetIdentity)
    return yield* changed();
  const { leaf } = location;
  const existingId = original?.placementId ?? row?.placementId;
  const placementId =
    existingId ?? SkillPlacementId.make(NodeCrypto.randomBytes(16).toString("hex"));
  const expectedRowVersion = row?.rowVersion ?? original?.expectedRowVersion ?? 0;
  const cas = { placementId, expectedRowVersion };
  const revision = materialized
    ? { ...materialized.ref, treeDigest: materialized.treeDigest }
    : (prior?.revision ?? original!.revision);
  const literalTarget = materialized?.directory ?? prior?.literal ?? original!.plannedLiteral;
  if (undo && materialized) {
    const restore = undo.kind === "update" ? original?.prior : prior;
    if (revision.treeDigest !== restore?.revision.treeDigest) return yield* changed();
    if (literalTarget !== restore.literal) return yield* changed();
  }
  const requiresClaudeAlias = row?.requiresClaudeAlias ?? projectId !== null;
  const { treeDigest: materializedTreeDigest, ...source } = revision;
  const draft = {
    ...location,
    ...source,
    materializedTreeDigest,
    literalTarget,
    requiresClaudeAlias,
  };
  const entry =
    "identity" in before
      ? { ...before, identity: Checkout.serializeSkillIdentity(before.identity) }
      : before;
  const json =
    action.kind === "forget"
      ? yield* Checkout.encodeSkillCheckoutWitnessJson(witness).pipe(Effect.mapError(changed))
      : null;
  const snapshot = json && { ...draft, createdAt: row!.createdAt, checkoutLocatorJson: json };
  const forgetSnapshot = original?.forgetSnapshot || snapshot;
  const path = { leaf, witness, before: entry, plannedLiteral: literalTarget };
  const plan: typeof LinkPlan.Type = {
    ...cas,
    ...path,
    revision,
    version: 1,
    mode: "link",
    environmentId: input.environmentId,
    action: undo?.undoAction ?? (action.kind === "update" ? "update-link" : action.kind),
    ...(prior && { prior }),
    ...(forgetSnapshot && { forgetSnapshot }),
  };
  const metadataOnly = !materialized && before.kind !== "link";
  const observedImage = linkImage(before);
  const literalDigest = sha256Digest(literalTarget);
  const after = materialized ? `link:${literalDigest.slice(7)}` : "absent";
  const postimage = metadataOnly ? metadataImage : after;
  const recordOnly = witness.scope === "worktree" && observedImage === postimage;
  const preimage = recordOnly ? unrecordedImage : observedImage;
  const prove = deps.targets.proveDestinationRecovery(witness, targetIdentity, leaf);
  const { worker, placementStore: store } = deps;

  const rows: Effect.Success<ReturnType<typeof Realize.realizeCheckoutLinks>>["rows"] = [];
  const context =
    yield* Effect.context<Effect.Services<ReturnType<typeof Realize.realizeCheckoutLinks>>>();
  const realize = Effect.fn("skillLink.realizeWorktrees")(
    function* (operationId: OpId, mode: "ensure" | "update" | "remove") {
      if (projectId === null) return;
      for (const { checkoutPath } of checkouts) {
        const result = yield* Effect.result(
          Realize.realizeCheckoutLinks(deps, {
            environmentId: input.environmentId,
            projectId,
            checkoutPath,
            operationId,
            mode,
            links: [{ ...draft, realizations, priorLiteral: prior?.literal }],
          }),
        );
        if (Result.isFailure(result)) {
          rows.push(...result.failure.rows);
          return "io" as const;
        }
        rows.push(...result.success.rows);
      }
    },
    (effect) => Effect.provide(effect, context),
  );
  let kept = false;
  const observer: NonNullable<Sealed["observer"]> = {
    ...linkObserver,
    buildFinishDetails: (_op, status, _done, reason) => ({
      version: 1,
      ...(reason ? { reason } : {}),
      targets: [
        {
          ordinal: 0,
          status,
          ...(status === "applied" && kept ? { reason: "ignore-rule-kept" } : {}),
        },
      ],
    }),
  };
  const run = Effect.fn("skillLink.run")(function* (opId: Ops.SkillOperationId) {
    const proof = yield* prove.pipe(Effect.mapError(changed));
    if (proof.leaf !== leaf) return yield* changed();
    if (materialized) {
      const { reason } = yield* syncLinkRules(deps, proof, input.environmentId, { add: leaf });
      if (reason) return { kind: "conflict", reason } as const;
      const swap =
        before.kind !== "link"
          ? worker.placeLink(proof, { kind: "absent" }, literalTarget)
          : witness.scope === "worktree" && before.target === literalTarget
            ? Effect.succeed(before)
            : worker.replaceLink(proof, before, literalTarget, opId);
      const placed = yield* Effect.result(swap);
      if (Result.isFailure(placed))
        return placed.failure.reason === "unsupported"
          ? ({ kind: "conflict", reason: "unsupported-platform" } as const)
          : yield* placed.failure;
      yield* realize(opId, action.kind === "update" ? "update" : "ensure");
      const identity = Checkout.serializeSkillIdentity(placed.success.identity);
      const receipt = { version: 1, kind: "link", identity, literalDigest } as const;
      return { kind: "done", receipt } as const;
    }
    if (undo?.sqlOnly) return { kind: "done" } as const;
    if (removesLink(plan.action)) {
      const reason = yield* realize(opId, "remove");
      if (reason) return { kind: "conflict", reason } as const;
      if (rows.length > 0) {
        const saved = yield* Effect.result(store.writeLinkRealizations(placementId, draft, rows));
        if (Result.isFailure(saved)) return { kind: "conflict", reason: "storage-error" } as const;
      }
    }
    if (before.kind === "link") yield* worker.removeLink(proof, before);
    const exclude =
      witness.scope === "worktree" ? { operationId: opId } : { placementId, operationId: opId };
    const drop = { drop: leaf, exclude };
    kept = (yield* syncLinkRules(deps, proof, input.environmentId, drop)).kept;
    return { kind: "done" } as const;
  });
  const claim = {
    ...witness,
    boundaryIdentity: proved.boundary.identity,
    leafKey: Claims.skillLeafKey(leaf),
  };
  const claims = Claims.buildSkillRootClaims({
    ...claim,
    rootFamilies: ["neutral"],
  });
  const checkLive = Claims.composeProjectLiveCheck(deps.sql, projectId, witness.workspaceRoot);
  return {
    kind: undo?.kind ?? action.kind,
    ...(undoOfOpId && { related: { purpose: "undo", opId: undoOfOpId } as const }),
    targetIdentity,
    projectId,
    plan,
    observer,
    claims,
    ...(checkLive && { checkLive }),
    operationClasses: ["filesystem"],
    preconditionDigest: version,
    steps: [{ preimage, postimage, undo: null, run }],
    commitApplied: Effect.fn("skillLink.commit")(function* (lastOperationId, operation) {
      const receipt = operation.steps[0]?.receipt;
      const entryIdentity =
        receipt?.kind === "link" ? Checkout.parseSkillIdentity(receipt.identity) : undefined;
      yield* writeLink(store, plan, lastOperationId, entryIdentity);
      if (materialized && rows.length > 0)
        yield* store
          .writeLinkRealizations(placementId, draft, rows)
          .pipe(Effect.mapError(settlementFailure));
    }),
  };
});

const apply = Effect.fn("skillLink.apply")(function* (
  deps: Deps,
  input: Copy.CopyInstallApplyInput,
  direction: "forward" | "undo",
) {
  const context = yield* Effect.context<Effect.Services<ReturnType<typeof inspect>>>();
  const { stateDir } = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const real = yield* fs.realPath(stateDir).pipe(Effect.orElseSucceed(() => null));
  const observer = makeLinkObserver({ ...deps, path: yield* Path.Path, stateDir: real });
  let review: (typeof Review.Type & { action: LinkAction }) | undefined;
  const materialize = deps.materializer.materialize;
  let cache: Materializer.LibraryMaterializedSkill | undefined;
  const unavailable = (cause: unknown) => new ExecError({ reason: "revision-unavailable", cause });
  return yield* deps.executor.execute({
    ...input,
    placementReplay: true,
    operationClass: "filesystem",
    direction,
    prepare: Effect.fn("skillLink.prepare")(function* ({ action: kind, evidence }) {
      const metadata = Option.getOrUndefined(decodeReview(evidence.metadata));
      const invalid = new ExecError({ reason: "review-invalid" });
      if (!metadata || !actions.some((link) => link === kind)) return yield* invalid;
      const valid =
        direction === "undo"
          ? metadata.opId !== undefined && kind.startsWith("undo-")
          : !metadata.opId && journalKind(metadata.action) === kind;
      if (!valid) return yield* invalid;
      review = metadata as NonNullable<typeof review>;
      if (!removing(metadata.action.kind as LinkKind) && !metadata.sqlOnly)
        cache = yield* materialize(metadata.ref).pipe(Effect.mapError(unavailable));
    }),
    seal: ({ evidence }) => {
      if (!review) return Effect.fail(changed());
      const plan = seal(deps, input, evidence, review.action, cache, observer, review.opId);
      return Effect.provide(plan, context);
    },
  });
});

/** @public Published with the Link facade in Slice F. */
export const applyLink = (deps: Deps, input: Copy.CopyInstallApplyInput) =>
  apply(deps, input, "forward");
/** @public Published with the Link facade in Slice F. */
export const applyLinkUndo = (deps: Deps, input: CopyUndoApplyInput) => apply(deps, input, "undo");
