// @effect-diagnostics-next-line nodeBuiltinImport:off -- Allocate the placement ID before reserving its journal operation.
import * as NodeCrypto from "node:crypto";

import * as Lib from "@t3tools/contracts/library";
import * as Ops from "@t3tools/contracts/skillOperations";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Materializer from "../library/LibraryMaterializer.ts";
import { sha256Digest } from "../library/libraryRevision.ts";
import { requireSkillMutationAuthority, type SkillMutationSession } from "./SkillMutationTarget.ts";
import type { SkillOperationSealedPlan as Sealed } from "./SkillOperationExecutor.ts";
import { SkillOperationExecutorError as ExecError } from "./SkillOperationObservation.ts";
import type { SkillOperationReviewEvidence } from "./SkillOperationReviews.ts";
import { SkillPlacementId } from "./SkillPlacementStore.ts";
import * as Checkout from "./skillCheckoutWitness.ts";
import * as Copy from "./skillCopy.ts";
import { makeIsInsideWorkTree, makeIsTrackedSkillName } from "./skillGitIndex.ts";
import { sameIdentity } from "./skillIdentity.ts";
import { planLinkRules, syncLinkRules } from "./skillLinkRules.ts";
import * as Claims from "./skillOperationClaims.ts";
import { copyTarget, image, placementPreview } from "./skillPlacementPreview.ts";
import { linkImage, type LinkObservation } from "./skillTreeObservation.ts";

const actions = ["install-link", "update-link", "unlink", "relink", "forget"] as const;
type LinkKind = "install-link" | "update" | "unlink" | "relink" | "forget";
type LinkAction = Extract<Ops.SkillPlacementAction, { kind: LinkKind; mode?: "link" }>;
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
const Review = Struct({ action: Ops.SkillPlacementAction, ref: Ref });
const decodeReview = Schema.decodeUnknownOption(Review);
const journalKind = (action: Ops.SkillPlacementAction) =>
  action.kind === "update" ? (`update-${action.mode}` as const) : action.kind;

type Deps = Pick<
  Copy.CopyDependencies,
  "targets" | "placementStore" | "worker" | "reviews" | "executor" | "sql" | "excludes"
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
) {
  yield* requireSkillMutationAuthority(session);
  if (action.kind === "relink" && action.checkout) return yield* refuse("link-unavailable");
  const { placementStore: store, targets, worker } = deps;
  const install = action.kind === "install-link";
  const lookup = store.findPlacementById;
  const found = install
    ? Option.none()
    : yield* lookup(action.placementId).pipe(Effect.catch(() => refuse("storage-error")));
  const existing = Option.getOrUndefined(found);
  const row = existing?.placement;
  const entry = existing?.realizations[0];
  const literal = entry?.literalTarget;
  const treeDigest = row?.materializedTreeDigest;
  const managed = row?.mode === "link" && existing?.realizations.length === 1;
  if (!install && (!managed || !literal || !treeDigest))
    return yield* refuse("placement-unavailable");
  const oldRef = row && readRef(row);
  const dest = install ? action.destination : entry!.checkoutLocator.requested;
  const leaf = (install ? action.leaf : row!.leaf).normalize("NFC");
  const proved = yield* targets.proveDestination(session, dest, leaf, { observeLink: true });
  const { checkoutWitness: witness, git } = proved;
  if (!witness || witness.scope === "worktree") return yield* refuse("link-unavailable");
  const recorded = entry?.checkoutLocator;
  if (recorded && !Checkout.sameSkillCheckoutWitness(recorded, witness))
    return yield* refuse("changed");
  if (recorded && proved.leaf !== leaf) return yield* refuse("changed");
  if (!removing(action.kind)) {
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
  const root = { rootFamily: "neutral" as const, boundaryIdentity: proved.boundary.identity };
  const location = {
    scopeKind: witness.scope === "environment" ? ("environment" as const) : ("project" as const),
    projectId: witness.projectId,
    rootKind: witness.rootKind,
    leaf,
    ownedRootId: Claims.skillPhysicalRootKey(root),
    realizationCheckoutKey: witness.checkoutKey ?? "environment",
  };
  const { kind } = action;
  const absent = before.kind === "absent";
  const current = proved.entry;
  const symlink = current.kind === "present" && current.type === "SymbolicLink";
  const id = entry?.entryIdentity;
  const matches =
    before.kind === "link" &&
    before.target === literal &&
    (!id || sameIdentity(id, before.identity));
  const vacant = install || kind === "relink";
  if (kind === "forget" && (row?.intent !== "unlinked" || symlink || before.kind === "link"))
    return yield* refuse(
      "target-occupied",
      row?.intent === "unlinked" ? `Remove .agents/skills/${leaf}` : "Unlink first",
    );
  if (kind === "update" || kind === "unlink") {
    if (row?.intent !== "active") return yield* refuse("placement-unavailable");
    if (!matches && !(kind === "unlink" && absent)) return yield* refuse("target-occupied");
  }
  if (vacant) {
    if (!absent) return yield* refuse("target-occupied");
    if (row?.intent === "active" && entry?.observedState !== "missing")
      return yield* refuse("placement-unavailable");
    const slot = { ...location, leafKey: Claims.skillLeafKey(leaf) };
    yield* store
      .checkLinkVacant(slot, row && { ...row, expectedRowVersion })
      .pipe(Effect.catch((e) => refuse(vacancyReason(e))));
  }
  const ref = install || kind === "update" ? action.source : oldRef!;
  if (kind === "update" && sameRef(ref, oldRef!)) return yield* refuse("already-current");
  const evidence = [witness, leaf, expectedRowVersion, linkImage(before), ref] as const;
  const version = sha256Digest(encodeJson(evidence)).slice(7);
  const prior = oldRef && { revision: { ...oldRef, treeDigest: treeDigest! }, literal: literal! };
  return { proved, witness, before, prior, location, ref, version, row };
});

/** @public Published with the Link facade in Slice F. */
export const previewLink = Effect.fn("skillLink.preview")(
  function* (deps: Deps, input: PreviewInput) {
    const { action, environmentId } = input;
    const { proved, before, ref, version, row } = yield* inspect(deps, input.session, action);
    const drop = removing(action.kind);
    const owned = proved.git.kind === "owned";
    let gitEffect: Ops.SkillOperationTargetPreview["gitEffect"] = owned ? "protected-link" : "none";
    if (owned && drop) {
      const repo = { target: proved, environmentId };
      const seen = yield* deps.excludes.inspect(repo).pipe(Effect.orElseSucceed(() => null));
      const exclude = { placementId: row!.placementId };
      if (seen?.status === "ok") {
        const args = { inspectedLeaves: seen.managedLeaves, drop: proved.leaf, exclude };
        if (!(yield* planLinkRules(deps, proved, args)).kept) gitEffect = "leaf-rule-removal";
      }
    }
    const fs = yield* FileSystem.FileSystem;
    const aliasPath = `${proved.boundary.path}/.claude/skills`;
    const alias = yield* proved.projectId === null
      ? Effect.succeed("../.agents/skills")
      : fs.readLink(aliasPath).pipe(Effect.orElseSucceed(() => ""));
    const pre = imageOf(before);
    const added = { ...image("link"), revisionId: ref.revisionId };
    const after = action.kind === "forget" ? pre : drop ? image("absent") : added;
    const reason = alias === "../.agents/skills" ? {} : { reason: "claude-alias-missing" as const };
    const targets = [{ ...copyTarget(proved, pre, after), gitEffect, ...reason }];
    const summary =
      action.kind === "update"
        ? ({ kind: "update", mode: "link" } as const)
        : { kind: action.kind };
    const preview = placementPreview({ action: summary, direction: "forward", targets });
    const evidence = { targetIdentity: proved.targetIdentity, version, metadata: { action, ref } };
    const review = yield* deps.reviews.issue({
      ...input.session,
      environmentId,
      canIssue: input.canIssue,
      preview,
      action: journalKind(action),
      operationClass: "filesystem",
      evidence,
    });
    return { status: "ready" as const, reviewId: review.reviewId, wirePreview: preview(review) };
  },
  Effect.catch((error) =>
    Effect.succeed({
      status: "refused" as const,
      reason: error.reason,
      ...("correctiveAction" in error && { correctiveAction: error.correctiveAction }),
    }),
  ),
);

const seal = Effect.fn("skillLink.seal")(function* (
  deps: Deps,
  input: Copy.CopyInstallApplyInput,
  evidence: SkillOperationReviewEvidence,
  action: LinkAction,
  materialized: Materializer.LibraryMaterializedSkill | undefined,
): Effect.fn.Return<Sealed, ExecError, Effect.Services<ReturnType<typeof inspect>>> {
  const inspectResult = inspect(deps, input.session, action).pipe(Effect.mapError(changed));
  const { proved, witness, before, prior, location, version, row } = yield* inspectResult;
  const { targetIdentity, projectId } = proved;
  if (version !== evidence.version || targetIdentity !== evidence.targetIdentity)
    return yield* changed();
  const { leaf } = location;
  const placementId =
    row?.placementId ?? SkillPlacementId.make(NodeCrypto.randomBytes(16).toString("hex"));
  const cas = { placementId, expectedRowVersion: row?.rowVersion ?? 0 };
  const revision = materialized
    ? { ...materialized.ref, treeDigest: materialized.treeDigest }
    : prior!.revision;
  const literalTarget = materialized?.directory ?? prior!.literal;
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
  const path = { leaf, witness, before: entry, plannedLiteral: literalTarget };
  const plan: typeof LinkPlan.Type = {
    ...cas,
    ...path,
    revision,
    version: 1,
    mode: "link",
    action: action.kind === "update" ? "update-link" : action.kind,
    ...(prior && { prior }),
    ...(snapshot && { forgetSnapshot: snapshot }),
  };
  const sqlOnly = !materialized && before.kind !== "link";
  const preimage = linkImage(before);
  const literalDigest = sha256Digest(literalTarget);
  const after = materialized ? `link:${literalDigest.slice(7)}` : "absent";
  const postimage = sqlOnly ? "recorded-link-metadata" : after;
  const prove = deps.targets.proveDestinationRecovery(witness, targetIdentity, leaf);
  const { worker, placementStore: store } = deps;
  let kept = false;
  const observer: NonNullable<Sealed["observer"]> = {
    allowZeroTargets: () => sqlOnly,
    proveTargets: () => (sqlOnly ? Effect.succeed([]) : Effect.map(prove, (p) => [p])),
    observeSteps: Effect.fn("skillLink.observe")(function* (op, targets) {
      const first = targets[0];
      const proof = first && "leaf" in first ? first : yield* prove;
      const seen = linkImage(yield* worker.observeLink(proof));
      return [sqlOnly && seen === preimage && op.steps[0]?.state === "done" ? postimage : seen];
    }),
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
        before.kind === "link"
          ? worker.replaceLink(proof, before, literalTarget, opId)
          : worker.placeLink(proof, { kind: "absent" }, literalTarget);
      const placed = yield* Effect.result(swap);
      if (Result.isFailure(placed))
        return placed.failure.reason === "unsupported"
          ? ({ kind: "conflict", reason: "unsupported-platform" } as const)
          : yield* placed.failure;
      const identity = Checkout.serializeSkillIdentity(placed.success.identity);
      const receipt = { version: 1, kind: "link", identity, literalDigest } as const;
      return { kind: "done", receipt } as const;
    }
    if (before.kind === "link") yield* worker.removeLink(proof, before);
    const drop = { drop: leaf, exclude: { placementId, operationId: opId } };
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
    kind: action.kind,
    targetIdentity,
    projectId,
    plan,
    observer,
    claims,
    ...(checkLive && { checkLive }),
    operationClasses: ["filesystem"],
    preconditionDigest: version,
    steps: [{ preimage, postimage, undo: null, run }],
    commitApplied: Effect.fn("skillLink.commit")((lastOperationId, operation) => {
      const receipt = operation.steps[0]?.receipt;
      const entryIdentity =
        receipt?.kind === "link" ? Checkout.parseSkillIdentity(receipt.identity) : undefined;
      const key = { ...cas, lastOperationId };
      const install = { ...draft, placementId, checkoutLocator: witness };
      const forget = { kind: "delete", expectedIntent: "unlinked" } as const;
      const off = action.kind === "forget" ? forget : { kind: "off" as const };
      const transition = entryIdentity ? { ...draft, kind: "on" as const, entryIdentity } : off;
      const write = row
        ? store.transitionLinkPlacementCas(key, transition)
        : store.insertLinkPlacement(install, entryIdentity!, lastOperationId);
      return write.pipe(Effect.mapError(settlementFailure), Effect.asVoid);
    }),
  };
});

/** @public Published with the Link facade in Slice F. */
export const applyLink = Effect.fn("skillLink.apply")(function* (
  deps: Deps,
  input: Copy.CopyInstallApplyInput,
) {
  const context = yield* Effect.context<Effect.Services<ReturnType<typeof inspect>>>();
  let action: LinkAction | undefined;
  const materialize = deps.materializer.materialize;
  let cache: Materializer.LibraryMaterializedSkill | undefined;
  const unavailable = (cause: unknown) => new ExecError({ reason: "revision-unavailable", cause });
  return yield* deps.executor.execute({
    ...input,
    placementReplay: true,
    operationClass: "filesystem",
    direction: "forward",
    prepare: Effect.fn("skillLink.prepare")(function* ({ action: kind, evidence }) {
      const metadata = Option.getOrUndefined(decodeReview(evidence.metadata));
      const expected = metadata && journalKind(metadata.action);
      if (expected !== kind || !metadata || !actions.some((link) => link === kind))
        return yield* new ExecError({ reason: "review-invalid" });
      action = metadata.action as LinkAction;
      if (!removing(action.kind))
        cache = yield* materialize(metadata.ref).pipe(Effect.mapError(unavailable));
    }),
    seal: ({ evidence }) =>
      action
        ? Effect.provide(seal(deps, input, evidence, action, cache), context)
        : Effect.fail(changed()),
  });
});
