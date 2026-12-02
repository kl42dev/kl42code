import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as PackageLibrary from "../library/PackageLibrary.ts";
import * as Excludes from "./GitSkillExcludes.ts";
import * as Target from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import * as Executor from "./SkillOperationExecutor.ts";
import type { SkillOperationExecutorError } from "./SkillOperationObservation.ts";
import * as Reviews from "./SkillOperationReviews.ts";
import { SkillPlacementStore } from "./SkillPlacementStore.ts";
import {
  applyCopyInstall,
  previewCopyInstall,
  type CopyInstallApplyInput,
  type CopyInstallDependencies,
  type CopyInstallPreviewInput,
  type CopyInstallPreviewResult,
} from "./skillCopy.ts";

export type { CopyInstallApplyInput, CopyInstallPreviewInput, CopyInstallPreviewResult };

export interface SkillPlacementsShape {
  readonly previewCopyInstall: (
    input: CopyInstallPreviewInput,
  ) => Effect.Effect<CopyInstallPreviewResult, never>;
  readonly applyCopyInstall: (
    input: CopyInstallApplyInput,
  ) => Effect.Effect<Executor.SkillOperationExecuteResult, SkillOperationExecutorError>;
}

const make = Effect.gen(function* () {
  const deps: CopyInstallDependencies = {
    platform: yield* HostProcess.Platform,
    architecture: yield* HostProcess.Architecture,
    sql: yield* SqlClient.SqlClient,
    library: yield* PackageLibrary.PackageLibrary,
    targets: yield* Target.SkillMutationTarget,
    worker: yield* Worker.SkillMutationWorker,
    excludes: yield* Excludes.GitSkillExcludes,
    reviews: yield* Reviews.SkillOperationReviews,
    executor: yield* Executor.SkillOperationExecutor,
    placementStore: yield* SkillPlacementStore,
  };

  return {
    previewCopyInstall: Effect.fn("SkillPlacements.previewCopyInstall")((input) =>
      previewCopyInstall(deps, input),
    ),
    applyCopyInstall: Effect.fn("SkillPlacements.applyCopyInstall")((input) =>
      applyCopyInstall(deps, input),
    ),
  } satisfies SkillPlacementsShape;
});

/** @public Internal facade for Skills placement Preview and Apply operations. */
export class SkillPlacements extends Context.Service<SkillPlacements, SkillPlacementsShape>()(
  "t3/skills/SkillPlacements",
) {
  static readonly layer = Layer.effect(SkillPlacements, make);
}
