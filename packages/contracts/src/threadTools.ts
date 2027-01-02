import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

import {
  ForwardCompatibleOptional,
  ForwardCompatibleUnion,
  isUnknownUnionMember,
  NonNegativeInt,
  ThreadId,
} from "./baseSchemas.ts";

export const THREAD_TOOLS_READ_METHOD = "orchestration.readThreadTools";

const Version = Schema.Literal(1);
const MaxJsonBytes = 32 * 1024;
const MaxGroups = 16;
const MaxTools = 128;
const MaxProviderRows = 32;
const MaxOffIds = 32;

export const ThreadToolsReadCapabilities = Schema.Struct({
  threadToolsReadVersion: ForwardCompatibleOptional(Version),
});
export type ThreadToolsReadCapabilities = typeof ThreadToolsReadCapabilities.Type;

export const ThreadToolsReadInput = Schema.Struct({ threadId: ThreadId });
export type ThreadToolsReadInput = typeof ThreadToolsReadInput.Type;

export class ThreadToolsReadError extends Schema.TaggedError<
  ThreadToolsReadError,
  { readonly brand: unique symbol }
>()("ThreadToolsReadError", {
  threadId: ThreadId,
  reason: Schema.Literals(["not_found", "unavailable", "timeout"]),
}) {
  override get message(): string {
    return "Could not read thread tools.";
  }
}

export const ThreadToolsGroupId = Schema.Literals([
  "core",
  "delegation",
  "threads",
  "scheduling",
  "projects",
  "worktree",
  "browser",
  "visuals",
  "devices",
  "pullRequests",
  "issues",
  "library",
  "linkedEnvironments",
  "environment",
]);
export type ThreadToolsGroupId = typeof ThreadToolsGroupId.Type;

// The v1 wire vocabulary lets an older reader skip descriptor IDs from a newer registry.
export const ThreadToolsToolName = Schema.Literals([
  "t3_submit_output",
  "send_to_user",
  "message_user",
  "user_status_update",
  "request_secret",
  "t3_background_wait",
  "tool_search",
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "task_cancel",
  "t3_workflow_stop",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_wait",
  "t3_thread_update",
  "t3_thread_send",
  "t3_thread_interrupt",
  "create_threads",
  "t3_thread_launch",
  "t3_thread_link",
  "t3_thread_note",
  "t3_orchestration_roster",
  "t3_thread_search",
  "t3_thread_organize",
  "t3_captain_thread",
  "t3_thread_configure",
  "t3_thread_transfer",
  "t3_queue",
  "t3_pending_request",
  "t3_attachment_prepare_upload",
  "t3_attachment_discard",
  "t3_thread_send_attachments",
  "list_scheduled_tasks",
  "schedule_task",
  "delete_scheduled_task",
  "run_scheduled_task_now",
  "t3_project_list",
  "t3_project_read",
  "t3_project_create",
  "t3_project_update",
  "t3_project_delete",
  "t3_project_clone",
  "t3_worktree_list",
  "t3_worktree_status",
  "t3_worktree_handoff",
  "preview_status",
  "preview_open",
  "preview_dialog",
  "preview_navigate",
  "preview_resize",
  "preview_set_appearance",
  "preview_snapshot",
  "preview_act",
  "preview_evaluate",
  "preview_wait_for",
  "preview_recording_start",
  "preview_recording_stop",
  "t3_preview_list",
  "t3_preview_close",
  "html_preview",
  "html_render",
  "device_list",
  "device_open",
  "device_screenshot",
  "device_close",
  "link_pull_request",
  "link_pull_requests",
  "unlink_pull_request",
  "unlink_pull_requests",
  "list_thread_pull_requests",
  "watch_pull_request",
  "unwatch_pull_request",
  "write_pull_request_guides",
  "read_pull_request_guide",
  "pull_request_read",
  "pull_request_list",
  "pull_request_create",
  "pull_request_update",
  "pull_request_respond",
  "pull_request_review",
  "pull_request_merge",
  "ci_logs",
  "ci_rerun",
  "list_issues",
  "read_issue",
  "create_issue",
  "comment_on_issue",
  "set_issue_state",
  "link_issue",
  "unlink_issue",
  "list_thread_issues",
  "library_list",
  "library_read_revision",
  "library_get_selection",
  "library_preview_selection",
  "library_commit_selection",
  "library_sync_project",
  "t3_environment_links",
  "t3_environment_link",
  "t3_environment_unlink",
  "t3_environment_read",
  "t3_environment_preferences_update",
  "t3_theme_read",
  "t3_theme_set",
]);
export type ThreadToolsToolName = typeof ThreadToolsToolName.Type;

const policyFields = {
  revision: NonNegativeInt,
  off: Schema.Array(ThreadToolsGroupId).check(Schema.isMaxLength(MaxOffIds), Schema.isUnique()),
  unknownOffCount: NonNegativeInt.check(Schema.isLessThanOrEqualTo(MaxOffIds)),
  restrictedWork: Schema.Literals(["active", "inactive", "unknown"]),
};
const OffIdsOnWire = Schema.Array(
  Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,32}$/)),
).check(Schema.isMaxLength(MaxOffIds), Schema.isUnique());
const isKnownGroup = Schema.is(ThreadToolsGroupId);
function decodeOffIds(policy: {
  readonly off: ReadonlyArray<string>;
  readonly unknownOffCount: number;
}) {
  const off = policy.off.filter(isKnownGroup);
  return {
    off,
    unknownOffCount: Math.min(MaxOffIds, policy.unknownOffCount + policy.off.length - off.length),
  };
}

const Summary = Schema.Struct({ version: Version, ...policyFields });
export const ToolkitPolicySummary = Schema.Struct({ ...Summary.fields, off: OffIdsOnWire }).pipe(
  Schema.decodeTo(Summary, {
    decode: SchemaGetter.transform((summary) => ({ ...summary, ...decodeOffIds(summary) })),
    encode: SchemaGetter.passthrough(),
  }),
);
export type ToolkitPolicySummary = typeof ToolkitPolicySummary.Type;

const ReadOnlyPolicyEdit = Schema.Literals([
  "read_only",
  "peer_origin",
  "unsupported",
  "unavailable",
]);
const PolicyEditOnWire = Schema.Literals(["editable", "off_only", ...ReadOnlyPolicyEdit.literals]);
const Policy = Schema.Struct({
  ...policyFields,
  edit: ReadOnlyPolicyEdit,
});
function decodePolicyEdit(edit: typeof PolicyEditOnWire.Type): typeof ReadOnlyPolicyEdit.Type {
  return edit === "editable" || edit === "off_only" ? "read_only" : edit;
}
const CapabilityState = Schema.Literals(["granted", "withheld", "unknown"]);
const AttachmentCapabilities = Schema.Struct({
  browser: CapabilityState,
  devices: CapabilityState,
  backgroundWait: CapabilityState,
  /** Present only for a captain, whose groups hold its restricted tools. */
  captain: ForwardCompatibleOptional(CapabilityState),
});

const CallGate = Schema.Literals([
  "toolkit_off",
  "outside_client",
  "delegated_child",
  "links_off",
  "no_forge",
  "missing_browser",
  "missing_devices",
  "missing_background_wait",
  "policy_unavailable",
  "action_blocked",
  "conditional",
  "unknown",
]);
const ToolRequirement = Schema.Literals([
  "live_caller",
  "runtime_mode",
  "link_origin",
  "browser_host",
  "device_host",
  "resource_owner",
  "forge_authority",
  "issue_binding",
  "action_input",
  "active_run",
]);
const Tool = Schema.Struct({
  name: ThreadToolsToolName,
  access: Schema.Literals(["read", "write", "mixed"]),
  effect: Schema.Literals([
    "none",
    "passive_state",
    "own_run",
    "resource",
    "work",
    "depends_on_action",
  ]),
  destructiveHint: Schema.Boolean,
  protocolListing: Schema.Literals(["listed", "deferred", "hidden", "mixed", "unknown"]),
  serverListEvidence: Schema.Literals(["included", "omitted", "mixed", "unknown"]),
  callGate: Schema.optionalKey(CallGate),
  hiddenReason: Schema.optionalKey(
    Schema.Literals([...CallGate.literals, "not_attached", "regular_client_search"]),
  ),
  requires: Schema.Array(ToolRequirement).check(
    Schema.isMaxLength(ToolRequirement.literals.length),
    Schema.isUnique(),
  ),
});
const Group = Schema.Struct({
  id: ThreadToolsGroupId,
  control: Schema.Literals(["switch", "core", "device_upgrade"]),
  choice: Schema.Literals(["default", "off", "unknown"]),
  tools: Schema.Array(Tool).check(Schema.isMaxLength(MaxTools)),
});
const ForwardGroup = Schema.Struct({
  ...Group.fields,
  tools: Schema.Array(ForwardCompatibleUnion([Tool], "name")).check(Schema.isMaxLength(MaxTools)),
});

const namePart = "[A-Za-z0-9._-]+(?: [A-Za-z0-9._-]+)*";
const namePattern = new RegExp(`^(?:${namePart}|@${namePart}/${namePart})(?:[:@/]${namePart})*$`);
const urlOrDrivePrefix = /^(?:https?|ftps?|file|wss?|ssh|mailto|data|[a-z]):/i;
export const ThreadToolsProviderName = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(namePattern),
  Schema.makeFilter(
    (name) =>
      name === name.trim() &&
      !name.includes("..") &&
      !name.split(/[:@/]/).includes(".") &&
      !urlOrDrivePrefix.test(name),
  ),
);

const InventoryCoverage = Schema.Literals(["unknown", "configured", "partial", "observed"]);
const ObservedCount = NonNegativeInt.check(Schema.isLessThanOrEqualTo(200));
const Ordinal = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MaxProviderRows }));
const inventoryFields = {
  coverage: InventoryCoverage,
  observedAt: Schema.optionalKey(NonNegativeInt),
  truncated: Schema.optionalKey(Schema.Boolean),
};
const providerRowFields = { ordinal: Ordinal, name: Schema.optionalKey(ThreadToolsProviderName) };
const hasUniqueOrdinals = Schema.makeFilter(
  (rows: ReadonlyArray<{ readonly ordinal: number }>) =>
    new Set(rows.map((row) => row.ordinal)).size === rows.length ||
    "Provider rows must have unique ordinals.",
);
const Provider = Schema.Union([
  Schema.Struct({ visibility: Schema.Literal("restricted") }),
  Schema.Struct({
    visibility: Schema.Literal("owner"),
    driver: Schema.Literals([
      "codex",
      "claudeAgent",
      "omlx",
      "cursor",
      "opencode",
      "pi",
      "omp",
      "grok",
      "antigravity",
      "kiro",
      "fx",
      "acpRegistry",
      "muse",
      "unknown",
    ]),
    delivery: Schema.Literals([
      "codex_split",
      "claude_search",
      "cursor_turn_config",
      "opencode_managed",
      "pi_extension",
      "omp_extension",
      "acp_http",
      "acp_over_acp",
      "acp_stdio",
      "acp_terminal",
      "muse_config",
      "unknown",
    ]),
    native: Schema.Struct({
      ...inventoryFields,
      coverage: Schema.Literals(["unknown", "partial", "observed"]),
      count: Schema.optionalKey(ObservedCount),
      knownNames: Schema.Array(Schema.Literals(["read", "glob", "grep", "bash"])).check(
        Schema.isMaxLength(4),
        Schema.isUnique(),
      ),
    }),
    mcp: Schema.Struct({
      ...inventoryFields,
      servers: Schema.Array(
        Schema.Struct({
          ...providerRowFields,
          state: Schema.Literals(["configured", "ready", "needs_sign_in", "failed", "unknown"]),
          source: Schema.optionalKey(Schema.Literals(["project", "user", "managed", "unknown"])),
          toolCount: Schema.optionalKey(ObservedCount),
        }),
      ).check(Schema.isMaxLength(MaxProviderRows), hasUniqueOrdinals),
    }),
    extensions: Schema.Struct({
      ...inventoryFields,
      plugins: Schema.Array(
        Schema.Struct({
          ...providerRowFields,
          state: Schema.Literals(["enabled", "disabled", "unknown"]),
        }),
      ).check(Schema.isMaxLength(MaxProviderRows), hasUniqueOrdinals),
      activityLineCount: Schema.optionalKey(
        NonNegativeInt.check(Schema.isLessThanOrEqualTo(MaxProviderRows)),
      ),
    }),
  }),
]);

const snapshotFields = {
  version: Version,
  threadId: ThreadId,
  sampledAt: NonNegativeInt,
  attachmentGeneration: NonNegativeInt,
  attachment: Schema.Struct({
    state: Schema.Literals(["attached", "unattached", "unknown"]),
    issued: AttachmentCapabilities,
    nextAttachment: AttachmentCapabilities,
  }),
  forge: Schema.Struct({
    state: Schema.Literals(["available", "unavailable", "unknown"]),
    observedAt: Schema.optionalKey(NonNegativeInt),
  }),
  deviceReadiness: Schema.Literals(["ready", "needs_setup", "unavailable", "unknown"]),
  catalog: Schema.Struct({
    mode: Schema.Literals(["plain", "server_deferred", "mixed", "unknown"]),
    listReturnedAt: Schema.optionalKey(NonNegativeInt),
    provenance: Schema.Literals(["server_list", "unknown"]),
    model: Schema.Literal("unconfirmed"),
  }),
  provider: Provider,
};
const WireSnapshot = Schema.Struct({
  ...snapshotFields,
  policy: Schema.Struct({ ...Policy.fields, off: OffIdsOnWire, edit: PolicyEditOnWire }),
  groups: Schema.Array(ForwardCompatibleUnion([ForwardGroup], "id")).check(
    Schema.isMaxLength(MaxGroups),
  ),
});
const hasUniqueDescriptors = Schema.makeFilter((groups: ReadonlyArray<typeof Group.Type>) => {
  const groupIds = new Set<string>();
  const toolNames = new Set<string>();
  for (const group of groups) {
    if (groupIds.has(group.id)) {
      return "Thread Tools responses must not contain duplicate group IDs.";
    }
    groupIds.add(group.id);
    for (const tool of group.tools) {
      if (toolNames.has(tool.name)) {
        return "Thread Tools responses must not contain duplicate tool names.";
      }
      toolNames.add(tool.name);
    }
  }
  return true;
});
const Snapshot = Schema.Struct({
  ...snapshotFields,
  policy: Policy,
  groups: Schema.Array(Group).check(Schema.isMaxLength(MaxGroups), hasUniqueDescriptors),
  unknownDescriptorCount: NonNegativeInt,
});

const BoundedWireSnapshot = Schema.toEncoded(WireSnapshot).check(
  Schema.makeFilter(
    (snapshot) =>
      new TextEncoder().encode(JSON.stringify(snapshot)).byteLength <= MaxJsonBytes ||
      "Thread Tools responses must fit within 32 KiB of encoded JSON.",
  ),
);

/** The omitted descriptor count is local to the reader and is never sent on the wire. */
export const ThreadToolsSnapshot = WireSnapshot.check(
  Schema.makeFilter(
    ({ groups }) =>
      groups.reduce(
        (total, group) => total + (isUnknownUnionMember(group) ? 0 : group.tools.length),
        0,
      ) <= MaxTools || "Thread Tools responses may contain at most 128 tool descriptors.",
  ),
).pipe(
  Schema.encodeTo(BoundedWireSnapshot),
  Schema.decodeTo(Schema.toType(Snapshot), {
    decode: SchemaGetter.transform((snapshot) => {
      let unknownDescriptorCount = 0;
      const groups = snapshot.groups.flatMap((group) => {
        if (isUnknownUnionMember(group)) {
          unknownDescriptorCount++;
          return [];
        }
        const tools = group.tools.filter(
          (tool): tool is typeof Tool.Type => !isUnknownUnionMember(tool),
        );
        unknownDescriptorCount += group.tools.length - tools.length;
        return [{ ...group, tools }];
      });
      return {
        ...snapshot,
        policy: {
          ...snapshot.policy,
          ...decodeOffIds(snapshot.policy),
          edit: decodePolicyEdit(snapshot.policy.edit),
        },
        groups,
        unknownDescriptorCount,
      };
    }),
    encode: SchemaGetter.transform(({ unknownDescriptorCount: _, ...snapshot }) => snapshot),
  }),
);
export type ThreadToolsSnapshot = typeof ThreadToolsSnapshot.Type;
