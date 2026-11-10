import * as Schema from "effect/Schema";
import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProjectScript } from "./project.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const ProjectSetupInspectInput = Schema.Struct({ projectId: ProjectId });
export const ProjectSetupInventory = Schema.Struct({
  projectId: ProjectId,
  inventoryRevision: Schema.String,
  root: Schema.String,
  manifests: Schema.Array(Schema.Struct({ path: Schema.String, summary: Schema.String })),
  lockfiles: Schema.Array(Schema.String),
  envCandidates: Schema.Array(Schema.Struct({ path: Schema.String })),
  suggestedCommand: Schema.NullOr(Schema.String),
  warnings: Schema.Array(Schema.String),
  actionsSource: Schema.String,
  actionsBefore: Schema.Array(ProjectScript),
  aiGenerators: Schema.Array(Schema.Struct({ id: ProviderInstanceId, name: Schema.String })),
});
export type ProjectSetupInventory = typeof ProjectSetupInventory.Type;
export const ProjectSetupPreviewInput = Schema.Struct({
  projectId: ProjectId,
  inventoryRevision: Schema.String,
  worktreesDirectory: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  command: TrimmedNonEmptyString.check(Schema.isMaxLength(8192)),
  envFiles: Schema.Array(Schema.Struct({ path: Schema.String, required: Schema.Boolean })).check(
    Schema.isMaxLength(64),
  ),
  activation: Schema.Literals(["repositoryOnly", "activateForProject"]),
  replaceSetupActionId: Schema.optionalKey(Schema.String),
});
export type ProjectSetupPreviewInput = typeof ProjectSetupPreviewInput.Type;
export const ProjectSetupPreview = Schema.Struct({
  previewRevision: Schema.String,
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      before: Schema.NullOr(Schema.String),
      after: Schema.String,
      diff: Schema.String,
    }),
  ),
  actionsBefore: Schema.Array(ProjectScript),
  actionsAfter: Schema.Array(ProjectScript),
  activation: Schema.Literals(["repositoryOnly", "activateForProject"]),
  warnings: Schema.Array(Schema.String),
});
export type ProjectSetupPreview = typeof ProjectSetupPreview.Type;
export const ProjectSetupApplyInput = Schema.Struct({
  projectId: ProjectId,
  previewRevision: Schema.String,
});
export const ProjectSetupApplyResult = Schema.Struct({
  filesSaved: Schema.Array(Schema.String),
  actionActivated: Schema.Boolean,
  warnings: Schema.Array(Schema.String),
});
export const ProjectSetupAdviseInput = Schema.Struct({
  projectId: ProjectId,
  inventoryRevision: Schema.String,
  generatorId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
});
export const ProjectSetupAdvice = Schema.Struct({
  steps: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      cwd: Schema.String,
      command: Schema.String,
      purpose: Schema.String,
      evidencePaths: Schema.Array(Schema.String),
    }),
  ),
  envCandidates: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
  questions: Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String })),
  integrationNotes: Schema.Array(Schema.String),
  warnings: Schema.Array(Schema.String),
});
export class ProjectSetupError extends Schema.TaggedError<ProjectSetupError>()(
  "ProjectSetupError",
  {
    reason: Schema.Literals(["unavailable", "conflict", "unsafe", "invalid", "io", "ai"]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
