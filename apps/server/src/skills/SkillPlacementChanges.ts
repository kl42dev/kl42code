import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

export type SkillPlacementChange =
  | { readonly kind: "project-retired"; readonly projectId: ProjectId }
  | {
      readonly kind: "operation";
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId | null;
      readonly logicalRootKeys: ReadonlyArray<string>;
    };

export class SkillPlacementChanges extends Context.Service<
  SkillPlacementChanges,
  {
    readonly subscribe: (
      listener: (change: SkillPlacementChange) => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly notify: (change: SkillPlacementChange) => Effect.Effect<void>;
  }
>()("t3/skills/SkillPlacementChanges") {}
