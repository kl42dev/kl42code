import * as Schema from "effect/Schema";

import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const OmpSettingOption = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  description: Schema.optionalKey(Schema.String),
});

export const OmpSettingEntry = Schema.Struct({
  path: TrimmedNonEmptyString,
  tab: Schema.String,
  group: Schema.optionalKey(Schema.String),
  kind: Schema.Literals(["boolean", "enum", "submenu", "text", "multiselect", "providerLimits"]),
  valueType: Schema.String,
  label: Schema.String,
  description: Schema.String,
  warning: Schema.optionalKey(Schema.String),
  options: Schema.optionalKey(Schema.Array(OmpSettingOption)),
  // OMP withholds the value of a credential; `isSet` says whether one is stored.
  secret: Schema.optionalKey(Schema.Boolean),
  ordered: Schema.optionalKey(Schema.Boolean),
  value: Schema.optionalKey(Schema.Unknown),
  defaultValue: Schema.optionalKey(Schema.Unknown),
  isSet: Schema.Boolean,
  visible: Schema.Boolean,
});
export type OmpSettingEntry = typeof OmpSettingEntry.Type;

export const OmpSettingsState = Schema.Struct({
  tabs: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      groups: Schema.Array(Schema.String),
    }),
  ),
  settings: Schema.Array(OmpSettingEntry),
});
export type OmpSettingsState = typeof OmpSettingsState.Type;

export const OmpModelRoleScope = Schema.Literals(["global", "project"]);
export type OmpModelRoleScope = typeof OmpModelRoleScope.Type;

export const OmpModelRole = Schema.Struct({
  role: TrimmedNonEmptyString,
  name: Schema.String,
  tag: Schema.optionalKey(Schema.String),
  section: Schema.Literals(["chat", "kind"]),
  global: Schema.optionalKey(Schema.String),
  project: Schema.optionalKey(Schema.String),
  effective: Schema.optionalKey(Schema.String),
  resolved: Schema.optionalKey(Schema.String),
  provenance: Schema.String,
  models: Schema.Array(Schema.String),
});
export type OmpModelRole = typeof OmpModelRole.Type;

export const OmpModelRolesState = Schema.Struct({
  storage: OmpModelRoleScope,
  active: Schema.optionalKey(Schema.String),
  roles: Schema.Array(OmpModelRole),
});
export type OmpModelRolesState = typeof OmpModelRolesState.Type;

// OMP reads project settings from its working directory; null runs it in an empty directory.
const OmpConfigTarget = {
  instanceId: ProviderInstanceId,
  projectId: Schema.NullOr(ProjectId),
};

export const OmpGetSettingsInput = Schema.Struct(OmpConfigTarget);
export type OmpGetSettingsInput = typeof OmpGetSettingsInput.Type;

export const OmpSetSettingInput = Schema.Struct({
  ...OmpConfigTarget,
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  // Omitted removes the stored value so another layer or the default applies.
  value: Schema.optionalKey(Schema.Unknown),
});
export type OmpSetSettingInput = typeof OmpSetSettingInput.Type;

export const OmpGetModelRolesInput = Schema.Struct(OmpConfigTarget);
export type OmpGetModelRolesInput = typeof OmpGetModelRolesInput.Type;

export const OmpSetModelRoleInput = Schema.Struct({
  ...OmpConfigTarget,
  role: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  model: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  scope: Schema.optionalKey(OmpModelRoleScope),
});
export type OmpSetModelRoleInput = typeof OmpSetModelRoleInput.Type;

export class OmpConfigOperationError extends Schema.TaggedError<OmpConfigOperationError>()(
  "OmpConfigOperationError",
  {
    reason: Schema.Literals([
      "instance_not_found",
      "project_not_found",
      "project_required",
      "unsupported",
      "failed",
    ]),
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}
