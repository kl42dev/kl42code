import {
  ThreadToolsGroupId,
  type ThreadToolsSnapshot,
  type ThreadToolsToolName,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import { McpSchema, Tool } from "effect/ai";

import { CAPTAIN_TOOLS } from "./captainTools.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolExposure from "./McpToolExposure.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import { DeviceStandardToolkit, DeviceScreenshotToolkit } from "./toolkits/device/tools.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import { HtmlPreviewToolkit, HtmlRenderToolkit } from "./toolkits/html/tools.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { LibraryToolkit } from "./toolkits/library/tools.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewSnapshotToolkit, PreviewStandardToolkit } from "./toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { ToolSearchToolkit } from "./toolkits/toolSearch/tools.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";

type Group = ThreadToolsSnapshot["groups"][number];
type ToolRow = Group["tools"][number];
type Descriptor = Pick<ToolRow, "name" | "access" | "effect" | "destructiveHint" | "requires">;
type ListingGate = "delegated_child" | "links_off" | "no_forge" | "missing_background_wait";

const declarations = {
  ...AttachmentToolkit.tools,
  ...DeviceStandardToolkit.tools,
  ...DeviceScreenshotToolkit.tools,
  ...EnvironmentToolkit.tools,
  ...HtmlPreviewToolkit.tools,
  ...HtmlRenderToolkit.tools,
  ...IssuesToolkit.tools,
  ...LibraryToolkit.tools,
  ...MessageToolkit.tools,
  ...OrchestratorToolkit.tools,
  ...PreviewSnapshotToolkit.tools,
  ...PreviewStandardToolkit.tools,
  ...PreviewControlsToolkit.tools,
  ...ProjectToolkit.tools,
  ...PullRequestsToolkit.tools,
  ...ThemeToolkit.tools,
  ...ThreadToolkit.tools,
  ...ToolSearchToolkit.tools,
  ...WorktreeToolkit.tools,
};

const live = "live_caller";
const mode = "runtime_mode";
const origin = "link_origin";
const browserHost = "browser_host";
const deviceHost = "device_host";
const owner = "resource_owner";
const forge = "forge_authority";
const issue = "issue_binding";
const input = "action_input";
const run = "active_run";

function descriptor(
  name: ThreadToolsToolName,
  access: ToolRow["access"],
  effect: ToolRow["effect"],
  ...requires: ToolRow["requires"]
): Descriptor {
  return {
    name,
    access,
    effect,
    requires,
    destructiveHint:
      Context.getOrUndefined(declarations[name].annotations, Tool.Destructive) ??
      !Context.get(declarations[name].annotations, Tool.Readonly),
  };
}

const groups = {
  core: [
    descriptor("t3_submit_output", "write", "own_run", live, run),
    descriptor("send_to_user", "write", "own_run", live),
    descriptor("message_user", "write", "own_run", live, run),
    descriptor("user_status_update", "write", "own_run", live, run),
    descriptor("request_secret", "write", "own_run", live, run),
    descriptor("t3_background_wait", "read", "passive_state", live),
    descriptor("tool_search", "read", "passive_state", live),
  ],
  delegation: [
    descriptor("orchestrator_capabilities", "read", "none"),
    descriptor("delegate_task", "write", "work", live),
    descriptor("task_status", "write", "passive_state", live),
    descriptor("task_cancel", "write", "work", live),
    descriptor("t3_workflow_stop", "write", "work", live, mode, origin),
  ],
  threads: [
    descriptor("t3_thread_list", "read", "none"),
    descriptor("t3_thread_read", "read", "passive_state"),
    descriptor("t3_thread_wait", "read", "none"),
    descriptor("t3_thread_update", "write", "resource", live, mode, origin),
    descriptor("t3_thread_send", "write", "work", live, mode, origin),
    descriptor("t3_thread_interrupt", "write", "work", live, mode, origin),
    descriptor("create_threads", "write", "work", live),
    descriptor("t3_thread_launch", "write", "work", live),
    descriptor("t3_thread_link", "write", "resource", live),
    descriptor("t3_thread_note", "mixed", "depends_on_action", live, input),
    descriptor("t3_orchestration_roster", "read", "none"),
    descriptor("t3_thread_search", "read", "none"),
    descriptor("t3_thread_organize", "write", "resource", live, mode, origin),
    descriptor("t3_captain_thread", "write", "resource", live, mode, origin),
    descriptor("t3_thread_configure", "mixed", "depends_on_action", mode, origin, input),
    descriptor("t3_thread_transfer", "mixed", "depends_on_action", input),
    descriptor("t3_queue", "mixed", "depends_on_action", mode, origin, input),
    descriptor("t3_pending_request", "mixed", "depends_on_action", mode, origin, input),
    descriptor("t3_attachment_prepare_upload", "write", "resource", live, origin, owner),
    descriptor("t3_attachment_discard", "write", "resource", live, origin, owner),
    descriptor("t3_thread_send_attachments", "write", "work", live, mode, origin, owner),
  ],
  scheduling: [
    descriptor("list_scheduled_tasks", "read", "none"),
    descriptor("schedule_task", "mixed", "depends_on_action", live, input),
    descriptor("delete_scheduled_task", "write", "resource", live, mode, origin),
    descriptor("run_scheduled_task_now", "write", "work", live, mode, origin),
  ],
  projects: [
    descriptor("t3_project_list", "read", "none"),
    descriptor("t3_project_read", "read", "none"),
    descriptor("t3_project_create", "write", "resource", live, mode, origin),
    descriptor("t3_project_update", "write", "resource", live, mode, origin),
    descriptor("t3_project_delete", "write", "resource", live, mode, origin),
    descriptor("t3_project_clone", "write", "resource", live, mode, origin),
  ],
  worktree: [
    descriptor("t3_worktree_list", "read", "none"),
    descriptor("t3_worktree_status", "read", "none", live),
    descriptor("t3_worktree_handoff", "write", "work", live),
  ],
  browser: [
    descriptor("preview_status", "read", "none", live, browserHost),
    descriptor("preview_open", "write", "resource", live, browserHost),
    descriptor("preview_dialog", "write", "resource", live, browserHost, owner),
    descriptor("preview_navigate", "write", "resource", live, browserHost, owner),
    descriptor("preview_resize", "write", "resource", live, browserHost, owner),
    descriptor("preview_set_appearance", "write", "resource", live, browserHost, owner),
    descriptor("preview_snapshot", "read", "resource", live, browserHost, owner),
    descriptor("preview_act", "write", "resource", live, browserHost, owner),
    descriptor("preview_evaluate", "write", "resource", live, browserHost, owner),
    descriptor("preview_wait_for", "read", "none", live, browserHost, owner),
    descriptor("preview_recording_start", "write", "resource", live, browserHost, owner),
    descriptor("preview_recording_stop", "write", "resource", live, browserHost, owner),
    descriptor("t3_preview_list", "read", "none", live),
    descriptor("t3_preview_close", "write", "resource", live, owner),
  ],
  visuals: [
    descriptor("html_preview", "read", "resource", live, mode, input),
    descriptor("html_render", "write", "resource", live, mode, input),
  ],
  devices: [
    descriptor("device_list", "read", "none", live, deviceHost),
    descriptor("device_open", "write", "resource", live, deviceHost),
    descriptor("device_screenshot", "read", "none", live, deviceHost, owner),
    descriptor("device_close", "write", "resource", live, deviceHost, owner),
  ],
  pullRequests: [
    descriptor("link_pull_request", "write", "resource", mode, origin),
    descriptor("link_pull_requests", "write", "resource", mode, origin),
    descriptor("unlink_pull_request", "write", "resource", mode, origin),
    descriptor("unlink_pull_requests", "write", "resource", mode, origin),
    descriptor("list_thread_pull_requests", "read", "none"),
    descriptor("watch_pull_request", "write", "work", mode, origin),
    descriptor("unwatch_pull_request", "write", "resource", mode, origin),
    descriptor("write_pull_request_guides", "write", "work", mode, origin, forge),
    descriptor("read_pull_request_guide", "read", "none"),
    descriptor("pull_request_read", "read", "none", live, forge),
    descriptor("pull_request_list", "read", "none", live, forge),
    descriptor("pull_request_create", "write", "resource", live, forge),
    descriptor("pull_request_update", "write", "resource", live, forge),
    descriptor("pull_request_respond", "write", "resource", live, forge),
    descriptor("pull_request_review", "write", "resource", live, forge),
    descriptor("pull_request_merge", "write", "resource", live, forge),
    descriptor("ci_logs", "read", "none", live, forge),
    descriptor("ci_rerun", "write", "work", live, forge),
  ],
  issues: [
    descriptor("list_issues", "read", "none", issue),
    descriptor("read_issue", "read", "none", issue),
    descriptor("create_issue", "write", "resource", issue),
    descriptor("comment_on_issue", "write", "resource", issue),
    descriptor("set_issue_state", "write", "resource", issue),
    descriptor("link_issue", "write", "resource", mode, origin),
    descriptor("unlink_issue", "write", "resource", mode, origin),
    descriptor("list_thread_issues", "read", "none"),
  ],
  library: [
    descriptor("library_list", "read", "none"),
    descriptor("library_read_revision", "read", "none"),
    descriptor("library_get_selection", "read", "none"),
    descriptor("library_preview_selection", "read", "none"),
    descriptor("library_sync_project", "mixed", "depends_on_action", live, mode, origin, input),
    descriptor("library_commit_selection", "write", "resource", live, mode),
  ],
  linkedEnvironments: [
    descriptor("t3_environment_links", "read", "none"),
    descriptor("t3_environment_link", "write", "resource", live, mode),
    descriptor("t3_environment_unlink", "write", "resource", live, mode),
  ],
  environment: [
    descriptor("t3_environment_read", "read", "none"),
    descriptor("t3_environment_preferences_update", "write", "resource", live, mode, origin),
    descriptor("t3_theme_read", "read", "none"),
    descriptor("t3_theme_set", "write", "resource", live, mode),
  ],
} satisfies Record<ThreadToolsGroupId, ReadonlyArray<Descriptor>>;

export const mcpToolkitRegistry = ThreadToolsGroupId.literals.map(
  (id) =>
    ({
      id,
      control: id === "core" ? "core" : id === "devices" ? "device_upgrade" : "switch",
      tools: groups[id],
    }) satisfies Pick<Group, "id" | "control"> & { tools: ReadonlyArray<Descriptor> },
);

const captainOnlyTools: ReadonlySet<string> = new Set(
  Object.values(declarations).flatMap((tool) =>
    Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen) ===
    McpInvocationContext.captainsOnly
      ? [tool.name]
      : [],
  ),
);

export interface ToolkitListingFacts {
  readonly attachment: ThreadToolsSnapshot["attachment"]["state"];
  readonly capabilities?: ReadonlySet<string> | undefined;
  readonly delegated: boolean;
  /** A captain has its own short tool list, whatever the other facts say. */
  readonly captain?: boolean | undefined;
  readonly forge?: boolean | undefined;
  readonly links?: boolean | undefined;
  readonly plain: boolean;
  readonly deferred: boolean;
  readonly deferredTools?: ReadonlySet<ThreadToolsToolName> | undefined;
  readonly serverListEvidence: (name: ThreadToolsToolName) => ToolRow["serverListEvidence"];
}

const discoveryGates = new Map<
  typeof McpSchema.EnabledWhen.Service,
  ListingGate | "outside_client" | "captains_only"
>([
  [McpInvocationContext.hiddenFromOutsideClients, "outside_client"],
  [McpInvocationContext.hiddenFromSubagents, "delegated_child"],
  [McpInvocationContext.hiddenWithoutBackgroundWait, "missing_background_wait"],
  [McpInvocationContext.hiddenWithoutForge, "no_forge"],
  [McpInvocationContext.hiddenWhileLinksOff, "links_off"],
  [McpInvocationContext.captainsOnly, "captains_only"],
]);

function listingGate(
  name: ThreadToolsToolName,
  facts: ToolkitListingFacts,
): ListingGate | "unknown" | undefined {
  const enabledWhen = Context.getOrUndefined(declarations[name].annotations, McpSchema.EnabledWhen);
  if (enabledWhen === undefined) return;
  // Every inventory row describes a managed thread, never an outside-client catalog.
  const gate = discoveryGates.get(enabledWhen);
  // Rows for the other role never get here; see describeMcpToolkits.
  if (gate === "outside_client" || gate === "captains_only") return;
  if (gate === undefined) return "unknown";
  const visible = McpInvocationContext.discoveryGateAllows(gate, {
    thread: true,
    delegated: facts.delegated,
    backgroundWait: facts.capabilities?.has("background-wait"),
    links: facts.links,
    forge: facts.forge,
  });
  return visible === undefined ? "unknown" : visible ? undefined : gate;
}

function describeTool(
  tool: Descriptor,
  id: ThreadToolsGroupId,
  facts: ToolkitListingFacts,
): ToolRow {
  const gate = listingGate(tool.name, facts);
  const serverListEvidence = gate === "unknown" ? "unknown" : facts.serverListEvidence(tool.name);
  const capability =
    id === "devices" ? "missing_devices" : id === "browser" ? "missing_browser" : undefined;
  const callGate =
    gate ??
    (capability !== undefined &&
    facts.capabilities !== undefined &&
    !McpToolExposure.hasDiscoveryCapability(tool.name, facts.capabilities)
      ? capability
      : tool.requires.length > 0
        ? "conditional"
        : undefined);
  const hiddenReason =
    facts.attachment === "unattached"
      ? "not_attached"
      : callGate !== undefined && callGate !== "unknown" && callGate !== "conditional"
        ? callGate
        : tool.name === McpToolExposure.TOOL_SEARCH && facts.plain && !facts.deferred
          ? "regular_client_search"
          : undefined;
  const plain = tool.name === McpToolExposure.TOOL_SEARCH ? "hidden" : "listed";
  const deferred = McpToolExposure.isDirectTool(tool.name)
    ? "listed"
    : facts.deferredTools === undefined
      ? "unknown"
      : facts.deferredTools.has(tool.name)
        ? "listed"
        : "deferred";
  const protocolListing =
    hiddenReason !== undefined
      ? "hidden"
      : facts.attachment !== "attached" ||
          gate === "unknown" ||
          (capability !== undefined && facts.capabilities === undefined)
        ? "unknown"
        : facts.plain && facts.deferred
          ? plain === deferred
            ? plain
            : deferred === "unknown"
              ? "unknown"
              : "mixed"
          : facts.plain
            ? plain
            : facts.deferred
              ? deferred
              : "unknown";
  return {
    ...tool,
    protocolListing,
    serverListEvidence,
    ...(callGate === undefined ? {} : { callGate }),
    ...(hiddenReason === undefined ? {} : { hiddenReason }),
  };
}

export function describeMcpToolkits(facts: ToolkitListingFacts): ThreadToolsSnapshot["groups"] {
  // Older clients refuse a snapshot with an unknown reason for a tool they know, so the rows a role
  // cannot have are left out instead of explained.
  return mcpToolkitRegistry.flatMap(({ id, control, tools }) => {
    const rows = tools.filter(({ name }) =>
      facts.captain === true ? CAPTAIN_TOOLS.has(name) : !captainOnlyTools.has(name),
    );
    return rows.length === 0
      ? []
      : [
          {
            id,
            control,
            choice: "default" as const,
            tools: rows.map((tool) => describeTool(tool, id, facts)),
          },
        ];
  });
}
