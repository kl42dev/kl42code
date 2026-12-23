import type { EnvironmentId } from "@t3tools/contracts";
import * as Ops from "@t3tools/contracts/skillOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as LibraryMaterializer from "../library/LibraryMaterializer.ts";
import * as PackageLibrary from "../library/PackageLibrary.ts";
import * as Excludes from "./GitSkillExcludes.ts";
import * as Source from "./SkillMutationSource.ts";
import * as Target from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import * as Executor from "./SkillOperationExecutor.ts";
import * as Journal from "./SkillOperationJournal.ts";
import {
  decodeOperationEnvelope,
  type SkillOperationExecutorError,
} from "./SkillOperationObservation.ts";
import * as Reviews from "./SkillOperationReviews.ts";
import { SkillPlacementStore } from "./SkillPlacementStore.ts";
import {
  applyCopyInstall,
  applyCopyRemove,
  applyCopyUpdate,
  previewCopyInstall,
  previewCopyRemove,
  previewCopyUpdate,
  type CopyDependencies,
  type CopyInstallApplyInput,
  type CopyInstallPreviewInput,
  type CopyInstallPreviewResult,
  type CopyRemoveApplyInput,
  type CopyRemovePreviewInput,
  type CopyRemovePreviewResult,
  type CopyUpdateApplyInput,
  type CopyUpdatePreviewInput,
  type CopyUpdatePreviewResult,
} from "./skillCopy.ts";
import { decodeCopyPersistedPlan } from "./skillCopyRecovery.ts";
import {
  applyCopyUndo,
  previewCopyUndo,
  type CopyUndoApplyInput,
  type CopyUndoPreviewInput,
  type CopyUndoPreviewResult,
} from "./skillCopyUndo.ts";
import * as Link from "./skillLink.ts";
import * as Realize from "./skillLinkRealize.ts";
import { syncLinkRules } from "./skillLinkRules.ts";
import {
  applyCopyRepair,
  previewCopyRepair,
  type CopyRepairApplyInput,
  type CopyRepairPreviewInput,
  type CopyRepairPreviewResult,
} from "./skillOperationRepair.ts";

export type {
  CopyInstallApplyInput,
  CopyInstallPreviewInput,
  CopyInstallPreviewResult,
  CopyRemoveApplyInput,
  CopyRemovePreviewInput,
  CopyRemovePreviewResult,
  CopyRepairApplyInput,
  CopyRepairPreviewInput,
  CopyRepairPreviewResult,
  CopyUndoApplyInput,
  CopyUndoPreviewInput,
  CopyUndoPreviewResult,
  CopyUpdateApplyInput,
  CopyUpdatePreviewInput,
  CopyUpdatePreviewResult,
};

type LinkContext = Effect.Services<ReturnType<typeof Link.applyLink | typeof Link.previewLink>>;
type LinkPreview<Owner extends typeof Link.previewLink | typeof Link.previewLinkUndo> = (
  input: Parameters<Owner>[1],
) => Effect.Effect<Effect.Success<ReturnType<Owner>>>;
type LinkApply = (
  input: CopyInstallApplyInput,
) => Effect.Effect<
  Executor.SkillOperationExecuteResult,
  SkillOperationExecutorError | Ops.SkillOperationError
>;

export interface SkillPlacementsShape {
  readonly realizeNewCheckout: (input: {
    readonly environmentId: EnvironmentId;
    readonly sourceCwd: string;
    readonly worktreePath: string;
  }) => Effect.Effect<void>;
  readonly previewLink: LinkPreview<typeof Link.previewLink>;
  readonly previewLinkUndo: LinkPreview<typeof Link.previewLinkUndo>;
  readonly applyLink: LinkApply;
  readonly applyLinkUndo: LinkApply;
  readonly previewCopyInstall: (
    input: CopyInstallPreviewInput,
  ) => Effect.Effect<CopyInstallPreviewResult, never>;
  readonly applyCopyInstall: (
    input: CopyInstallApplyInput,
  ) => Effect.Effect<Executor.SkillOperationExecuteResult, SkillOperationExecutorError>;
  readonly previewCopyUpdate: (
    input: CopyUpdatePreviewInput,
  ) => Effect.Effect<CopyUpdatePreviewResult, never>;
  readonly applyCopyUpdate: (
    input: CopyUpdateApplyInput,
  ) => Effect.Effect<Executor.SkillOperationExecuteResult, SkillOperationExecutorError>;
  readonly previewCopyRemove: (
    input: CopyRemovePreviewInput,
  ) => Effect.Effect<CopyRemovePreviewResult, never>;
  readonly applyCopyRemove: (
    input: CopyRemoveApplyInput,
  ) => Effect.Effect<Executor.SkillOperationExecuteResult, SkillOperationExecutorError>;
  readonly previewCopyUndo: (
    input: CopyUndoPreviewInput,
  ) => Effect.Effect<CopyUndoPreviewResult, never>;
  readonly applyCopyUndo: (
    input: CopyUndoApplyInput,
  ) => Effect.Effect<Executor.SkillOperationExecuteResult, SkillOperationExecutorError>;
  readonly previewCopyRepair: (
    input: CopyRepairPreviewInput,
  ) => Effect.Effect<CopyRepairPreviewResult, never>;
  readonly applyCopyRepair: (
    input: CopyRepairApplyInput,
  ) => Effect.Effect<Executor.SkillOperationExecuteResult, SkillOperationExecutorError>;
}

const make = Effect.gen(function* () {
  const deps: CopyDependencies = {
    platform: yield* HostProcess.Platform,
    architecture: yield* HostProcess.Architecture,
    sql: yield* SqlClient.SqlClient,
    library: yield* PackageLibrary.PackageLibrary,
    targets: yield* Target.SkillMutationTarget,
    worker: yield* Worker.SkillMutationWorker,
    excludes: yield* Excludes.GitSkillExcludes,
    reviews: yield* Reviews.SkillOperationReviews,
    journal: yield* Journal.SkillOperationJournal,
    executor: yield* Executor.SkillOperationExecutor,
    placementStore: yield* SkillPlacementStore,
    source: Option.getOrUndefined(yield* Effect.serviceOption(Source.SkillMutationSource)),
  };
  const repairDeps = {
    ...deps,
    fs: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
  };

  const materializer = Option.getOrUndefined(
    yield* Effect.serviceOption(LibraryMaterializer.LibraryMaterializer),
  );
  const linkDeps = materializer && { ...deps, materializer };
  const linkContext = yield* Effect.context<LinkContext>();
  const noPreview = Effect.succeed({ status: "refused", reason: "link-unavailable" } as const);
  const noLink = Effect.fail(new Ops.SkillOperationError({ reason: "link-unavailable" }));
  const runLink =
    <I, A, E, B, F>(
      owner: (
        deps: Parameters<typeof Link.previewLink>[0],
        input: I,
      ) => Effect.Effect<A, E, LinkContext>,
      fallback: Effect.Effect<B, F>,
    ) =>
    (input: I): Effect.Effect<A | B, E | F> =>
      linkDeps ? Effect.provide(owner(linkDeps, input), linkContext) : fallback;

  const cleanLinkRules = Effect.fn("SkillPlacements.cleanLinkRules")(function* (
    { receipt, operation }: Executor.SkillOperationExecuteResult,
    { environmentId }: CopyInstallApplyInput,
  ) {
    if (receipt !== "reserved" || operation.status !== "applied") return;
    const plan = Option.flatMap(decodeOperationEnvelope(operation.planJson), ({ plan }) =>
      decodeCopyPersistedPlan(plan),
    );
    if (Option.isNone(plan)) return;
    const { witness, leaf } = plan.value;
    const clean = deps.targets
      .proveDestinationRecovery(witness, operation.targetIdentity, leaf)
      .pipe(
        Effect.flatMap((proof) => syncLinkRules(deps, proof, environmentId, {})),
        Effect.ignoreCause,
      );
    yield* deps.executor.withMaintenancePermit(clean);
  });

  return {
    realizeNewCheckout: Effect.fn("SkillPlacements.realizeNewCheckout")(
      (input: Parameters<SkillPlacementsShape["realizeNewCheckout"]>[0]) =>
        Realize.realizeNewCheckout(deps, input.environmentId, input),
      Effect.provideService(FileSystem.FileSystem, repairDeps.fs),
      Effect.provideService(Path.Path, repairDeps.path),
      (effect) => Effect.provide(effect, linkContext),
      Effect.catchCause(() => Effect.logWarning("Could not realize worktree Links")),
    ),
    previewLink: Effect.fn("SkillPlacements.previewLink")(runLink(Link.previewLink, noPreview)),
    previewLinkUndo: Effect.fn("SkillPlacements.previewLinkUndo")(
      runLink(Link.previewLinkUndo, noPreview),
    ),
    applyLink: Effect.fn("SkillPlacements.applyLink")(runLink(Link.applyLink, noLink)),
    applyLinkUndo: Effect.fn("SkillPlacements.applyLinkUndo")(runLink(Link.applyLinkUndo, noLink)),
    previewCopyInstall: Effect.fn("SkillPlacements.previewCopyInstall")((input) =>
      previewCopyInstall(deps, input),
    ),
    applyCopyInstall: Effect.fn("SkillPlacements.applyCopyInstall")((input) =>
      applyCopyInstall(deps, input).pipe(Effect.tap((result) => cleanLinkRules(result, input))),
    ),
    previewCopyUpdate: Effect.fn("SkillPlacements.previewCopyUpdate")((input) =>
      previewCopyUpdate(deps, input),
    ),
    applyCopyUpdate: Effect.fn("SkillPlacements.applyCopyUpdate")((input) =>
      applyCopyUpdate(deps, input).pipe(Effect.tap((result) => cleanLinkRules(result, input))),
    ),
    previewCopyRemove: Effect.fn("SkillPlacements.previewCopyRemove")((input) =>
      previewCopyRemove(deps, input),
    ),
    applyCopyRemove: Effect.fn("SkillPlacements.applyCopyRemove")((input) =>
      applyCopyRemove(deps, input),
    ),
    previewCopyUndo: Effect.fn("SkillPlacements.previewCopyUndo")((input) =>
      previewCopyUndo(deps, input),
    ),
    applyCopyUndo: Effect.fn("SkillPlacements.applyCopyUndo")((input) =>
      applyCopyUndo(deps, input),
    ),
    previewCopyRepair: Effect.fn("SkillPlacements.previewCopyRepair")((input) =>
      previewCopyRepair(repairDeps, input),
    ),
    applyCopyRepair: Effect.fn("SkillPlacements.applyCopyRepair")((input) =>
      applyCopyRepair(repairDeps, input),
    ),
  } satisfies SkillPlacementsShape;
});

/** @public Internal facade for Skills placement Preview and Apply operations. */
export class SkillPlacements extends Context.Service<SkillPlacements, SkillPlacementsShape>()(
  "t3/skills/SkillPlacements",
) {
  static readonly layer = Layer.effect(SkillPlacements, make);
}
