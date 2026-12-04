import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as PackageLibrary from "../library/PackageLibrary.ts";
import * as Excludes from "./GitSkillExcludes.ts";
import * as Source from "./SkillMutationSource.ts";
import * as Target from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import * as Executor from "./SkillOperationExecutor.ts";
import * as Journal from "./SkillOperationJournal.ts";
import type { SkillOperationExecutorError } from "./SkillOperationObservation.ts";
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
import {
  applyCopyUndo,
  previewCopyUndo,
  type CopyUndoApplyInput,
  type CopyUndoPreviewInput,
  type CopyUndoPreviewResult,
} from "./skillCopyUndo.ts";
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

export interface SkillPlacementsShape {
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

  return {
    previewCopyInstall: Effect.fn("SkillPlacements.previewCopyInstall")((input) =>
      previewCopyInstall(deps, input),
    ),
    applyCopyInstall: Effect.fn("SkillPlacements.applyCopyInstall")((input) =>
      applyCopyInstall(deps, input),
    ),
    previewCopyUpdate: Effect.fn("SkillPlacements.previewCopyUpdate")((input) =>
      previewCopyUpdate(deps, input),
    ),
    applyCopyUpdate: Effect.fn("SkillPlacements.applyCopyUpdate")((input) =>
      applyCopyUpdate(deps, input),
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
