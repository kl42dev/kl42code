import {
  AuthOrchestrationReadScope,
  isProviderNativeSubagentThread,
  ThreadToolsReadCapabilities,
  ToolkitPolicySummary,
  type EnvironmentId,
  type OrchestrationV2AppThread,
  type ThreadId,
  type ThreadToolsGroupId,
  type ThreadToolsReadError,
  type ThreadToolsSnapshot,
} from "@t3tools/contracts";
import type {
  ThreadToolsCopyKey,
  ThreadToolsReadFixture,
  ThreadToolsReadState,
} from "@t3tools/client-runtime/state/thread-tools-fixtures";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export const TOOLS_STACK_MIN_WIDTH = 352;

export interface ThreadToolsDirectReadRequest {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly expanded: boolean;
}

export interface ThreadToolsReadBinding {
  readonly state: ThreadToolsReadState;
  readonly refresh?: (() => void) | undefined;
}

/**
 * Port for the direct thread-tools query that Package C supplies in
 * `@t3tools/client-runtime/state/thread-tools`.
 */
export type UseDirectThreadToolsPort = (
  request: ThreadToolsDirectReadRequest,
) => ThreadToolsReadBinding;

type DirectFixture = Extract<ThreadToolsReadFixture, { readonly target: "direct" }>;
type DirectGroup = ThreadToolsSnapshot["groups"][number];
type DirectTool = DirectGroup["tools"][number];
type DirectProvider = Extract<ThreadToolsSnapshot["provider"], { readonly visibility: "owner" }>;
type CapabilityValue = ThreadToolsSnapshot["attachment"]["issued"]["browser"];
type CallGateCode = NonNullable<DirectTool["callGate"]>;
type HiddenReasonCode = NonNullable<DirectTool["hiddenReason"]>;
type RequirementCode = DirectTool["requires"][number];

const decodeReadCapabilities = Schema.decodeUnknownOption(ThreadToolsReadCapabilities);
const decodePolicySummary = Schema.decodeUnknownOption(ToolkitPolicySummary);

const NATIVE_CHILD_ATTRIBUTION_UNAVAILABLE = msg(
  "Owning thread attribution is unavailable for this provider subagent. Tool status is unknown.",
);

export const THREAD_TOOLS_COPY = {
  loading: msg("Loading thread tools…"),
  unsupported: msg("Update this environment to inspect thread tools."),
  forbidden: msg("This session cannot read thread tools."),
  unattributable: NATIVE_CHILD_ATTRIBUTION_UNAVAILABLE,
  read_only: msg("Read-only"),
  linked_summary: msg("Saved toolkit status from the owning environment."),
  linked_unknown: msg("Toolkit status is unknown on this linked view."),
  no_attachment: msg("No active T3 tool connection"),
  attachment_unknown: msg("Connection unknown"),
  policy_unavailable: msg("Toolkit policy is unavailable."),
  provider_unknown: msg("Provider details unavailable"),
  provider_empty: msg("None reported."),
  device_unavailable: msg("Device host unavailable"),
  catalog_unconfirmed: msg(
    "The setting applies to new calls. The agent may still show an older list.",
  ),
  read_error: msg("Could not load thread tools."),
  stale: msg("Showing an earlier sample. Refresh for current tool status."),
} as const satisfies Record<ThreadToolsCopyKey, string>;

const ERROR_REASON_LABELS = {
  not_found: msg("This thread could not be found on the environment."),
  unavailable: msg("Thread tools are currently unavailable."),
  timeout: msg("Reading thread tools timed out."),
} as const satisfies Record<ThreadToolsReadError["reason"], string>;

const GROUP_LABELS = {
  core: msg("Core"),
  delegation: msg("T3 delegation & workflows"),
  threads: msg("Threads, queue & attachments"),
  scheduling: msg("Scheduled tasks"),
  projects: msg("Projects"),
  worktree: msg("Worktree status & handoff"),
  browser: msg("Browser preview"),
  visuals: msg("Inline HTML visuals"),
  devices: msg("Simulators & emulators"),
  pullRequests: msg("Pull requests & CI"),
  issues: msg("Issues"),
  library: msg("Library"),
  linkedEnvironments: msg("Linked environments"),
  environment: msg("Environment & themes"),
} as const satisfies Record<ThreadToolsGroupId, string>;

const GROUP_CHOICE_LABELS = {
  default: msg("Default"),
  off: msg("Off"),
  unknown: msg("Unknown"),
} as const satisfies Record<DirectGroup["choice"], string>;

const GROUP_CONTROL_LABELS = {
  core: msg("Always on"),
  switch: msg("Read-only"),
  device_upgrade: msg("Read-only"),
} as const satisfies Record<DirectGroup["control"], string>;

const POLICY_EDIT_LABELS = {
  read_only: THREAD_TOOLS_COPY.read_only,
  peer_origin: msg("Read-only on this linked view"),
  unsupported: msg("Toolkit switches are not available on this environment."),
  unavailable: THREAD_TOOLS_COPY.policy_unavailable,
} as const satisfies Record<ThreadToolsSnapshot["policy"]["edit"], string>;

const RESTRICTED_WORK_LABELS = {
  active: msg("Restricted work active"),
  inactive: msg("No active restricted work"),
  unknown: msg("Restricted work unknown"),
} as const satisfies Record<ThreadToolsSnapshot["policy"]["restrictedWork"], string>;

const ATTACHMENT_STATE_LABELS = {
  attached: msg("Active T3 tool connection"),
  unattached: THREAD_TOOLS_COPY.no_attachment,
  unknown: THREAD_TOOLS_COPY.attachment_unknown,
} as const satisfies Record<ThreadToolsSnapshot["attachment"]["state"], string>;

const CAPABILITY_LABELS = {
  granted: msg("Granted"),
  withheld: msg("Withheld"),
  unknown: msg("Unknown"),
} as const satisfies Record<CapabilityValue, string>;

const CAPABILITY_ROW_LABELS = {
  browser: msg("Browser preview"),
  devices: msg("Devices"),
  backgroundWait: msg("Background wait"),
} as const;

const FORGE_STATE_LABELS = {
  available: msg("Available"),
  unavailable: msg("Unavailable"),
  unknown: msg("Unknown"),
} as const satisfies Record<ThreadToolsSnapshot["forge"]["state"], string>;

const DEVICE_READINESS_LABELS = {
  ready: msg("Ready"),
  needs_setup: msg("Needs setup"),
  unavailable: THREAD_TOOLS_COPY.device_unavailable,
  unknown: msg("Unknown"),
} as const satisfies Record<ThreadToolsSnapshot["deviceReadiness"], string>;

const CATALOG_MODE_LABELS = {
  plain: msg("Direct list"),
  server_deferred: msg("Deferred with tool search"),
  mixed: msg("Mixed"),
  unknown: msg("Unknown"),
} as const satisfies Record<ThreadToolsSnapshot["catalog"]["mode"], string>;

const CATALOG_PROVENANCE_LABELS = {
  server_list: msg("Observed from T3 server list"),
  unknown: msg("Server list not observed"),
} as const satisfies Record<ThreadToolsSnapshot["catalog"]["provenance"], string>;

const TOOL_ACCESS_LABELS = {
  read: msg("Read"),
  write: msg("Write"),
  mixed: msg("Read & write"),
} as const satisfies Record<DirectTool["access"], string>;

const TOOL_EFFECT_LABELS = {
  none: msg("No side effect"),
  passive_state: msg("Updates passive state"),
  own_run: msg("Affects current run"),
  resource: msg("Changes resource"),
  work: msg("Starts or changes work"),
  depends_on_action: msg("Depends on action"),
} as const satisfies Record<DirectTool["effect"], string>;

const PROTOCOL_LISTING_LABELS = {
  listed: msg("Listed"),
  deferred: msg("Deferred"),
  hidden: msg("Hidden"),
  mixed: msg("Mixed"),
  unknown: msg("Unknown"),
} as const satisfies Record<DirectTool["protocolListing"], string>;

const SERVER_EVIDENCE_LABELS = {
  included: msg("Included in server list"),
  omitted: msg("Omitted from server list"),
  mixed: msg("Mixed server list"),
  unknown: msg("Server list unknown"),
} as const satisfies Record<DirectTool["serverListEvidence"], string>;

const CALL_GATE_LABELS = {
  toolkit_off: msg("Toolkit is off"),
  outside_client: msg("Hidden from outside clients"),
  delegated_child: msg("Unavailable to delegated subagents"),
  links_off: msg("Linked environments are off"),
  no_forge: msg("No forge connected"),
  missing_browser: msg("Browser capability not granted"),
  missing_devices: msg("Devices capability not granted"),
  missing_background_wait: msg("Background wait capability not granted"),
  policy_unavailable: msg("Toolkit policy unavailable"),
  action_blocked: msg("Blocked by action guard"),
  conditional: msg("Conditional at call time"),
  unknown: msg("Call gate unknown"),
} as const satisfies Record<CallGateCode, string>;

const HIDDEN_REASON_LABELS = {
  ...CALL_GATE_LABELS,
  not_attached: THREAD_TOOLS_COPY.no_attachment,
  regular_client_search: msg("Hidden on regular client search"),
} as const satisfies Record<HiddenReasonCode, string>;

const REQUIREMENT_LABELS = {
  live_caller: msg("Live caller"),
  runtime_mode: msg("Runtime mode"),
  link_origin: msg("Link authorization"),
  browser_host: msg("Browser host"),
  device_host: msg("Device host"),
  resource_owner: msg("Resource owner"),
  forge_authority: msg("Forge access"),
  issue_binding: msg("Issue tracker binding"),
  action_input: msg("Action arguments"),
  active_run: msg("Active run"),
} as const satisfies Record<RequirementCode, string>;

const DRIVER_LABELS = {
  codex: "Codex",
  claudeAgent: "Claude Code",
  omlx: "oMLX",
  cursor: "Cursor",
  opencode: "OpenCode",
  pi: "Pi",
  omp: "OMP",
  grok: "Grok",
  antigravity: "Antigravity",
  kiro: "Kiro",
  fx: "fx",
  acpRegistry: "ACP Registry",
  muse: "Muse Code",
} as const satisfies Record<Exclude<DirectProvider["driver"], "unknown">, string>;

const DELIVERY_LABELS = {
  codex_split: msg("Codex split HTTP"),
  claude_search: msg("Claude SDK with tool search"),
  cursor_turn_config: msg("Cursor per-turn MCP"),
  opencode_managed: msg("Managed OpenCode MCP"),
  pi_extension: msg("Pi HTTP extension"),
  omp_extension: msg("OMP HTTP extension"),
  acp_http: msg("ACP HTTP"),
  acp_over_acp: msg("MCP over ACP"),
  acp_stdio: msg("ACP stdio bridge"),
  acp_terminal: msg("ACP terminal bridge"),
  muse_config: msg("Muse session MCP"),
  unknown: msg("Unknown"),
} as const satisfies Record<DirectProvider["delivery"], string>;

const COVERAGE_LABELS = {
  unknown: msg("Unknown"),
  configured: msg("Configured"),
  partial: msg("Partial"),
  observed: msg("Observed"),
} as const satisfies Record<DirectProvider["mcp"]["coverage"], string>;

const MCP_SERVER_STATE_LABELS = {
  configured: msg("Configured"),
  ready: msg("Ready"),
  needs_sign_in: msg("Needs sign-in"),
  failed: msg("Failed"),
  unknown: msg("Unknown"),
} as const satisfies Record<DirectProvider["mcp"]["servers"][number]["state"], string>;

const MCP_SERVER_SOURCE_LABELS = {
  project: msg("Project"),
  user: msg("User"),
  managed: msg("Managed"),
  unknown: msg("Unknown"),
} as const satisfies Record<
  NonNullable<DirectProvider["mcp"]["servers"][number]["source"]>,
  string
>;

const PLUGIN_STATE_LABELS = {
  enabled: msg("Enabled"),
  disabled: msg("Disabled"),
  unknown: msg("Unknown"),
} as const satisfies Record<DirectProvider["extensions"]["plugins"][number]["state"], string>;

const MAX_ECMA_TIME_MS = 8_640_000_000_000_000;
const dateFormatters = new Map<string, Intl.DateTimeFormat>();

function tryFormatTimestamp(epochMs: number, locale: string): string | null {
  if (!Number.isFinite(epochMs) || Math.abs(epochMs) > MAX_ECMA_TIME_MS) return null;
  let formatter = dateFormatters.get(locale);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
    dateFormatters.set(locale, formatter);
  }
  try {
    return formatter.format(epochMs);
  } catch {
    return null;
  }
}

export function shouldStackToolsRow(width: number, fontScale: number): boolean {
  return width <= 0 || width < TOOLS_STACK_MIN_WIDTH * Math.max(1, fontScale);
}

export function isAgentInspectorReadActive(input: {
  readonly inSheet: boolean;
  readonly sheetOpen: boolean;
  readonly columnSupported: boolean;
  readonly auxiliaryPaneVisible: boolean;
}): boolean {
  return input.inSheet ? input.sheetOpen && !input.columnSupported : input.auxiliaryPaneVisible;
}

export type ThreadToolsCapabilityResolution = "unknown" | "supported" | "unsupported";
export type ThreadToolsGrantResolution = "unknown" | "granted" | "forbidden";

export function resolveThreadToolsCapability(
  serverConfig: { readonly environment: { readonly capabilities?: unknown } } | null | undefined,
): ThreadToolsCapabilityResolution {
  if (serverConfig === null || serverConfig === undefined) return "unknown";
  const decoded = Option.getOrNull(decodeReadCapabilities(serverConfig.environment.capabilities));
  return decoded?.threadToolsReadVersion === 1 ? "supported" : "unsupported";
}

export function resolveThreadToolsGrant(input: {
  readonly hasReadScope: boolean;
  readonly readScopeDenied: boolean;
}): ThreadToolsGrantResolution {
  if (input.readScopeDenied) return "forbidden";
  if (input.hasReadScope) return "granted";
  return "unknown";
}

export function selectLinkedThreadToolsState(input: {
  readonly expanded: boolean;
  readonly summary?: ToolkitPolicySummary | undefined;
}):
  | { readonly status: "collapsed" }
  | { readonly status: "linked"; readonly summary?: ToolkitPolicySummary } {
  if (!input.expanded) return { status: "collapsed" };
  return input.summary === undefined
    ? { status: "linked" }
    : { status: "linked", summary: input.summary };
}

export function readOptionalToolkitPolicySummary(
  thread: unknown,
): ToolkitPolicySummary | undefined {
  if (thread === null || typeof thread !== "object" || !("toolkitPolicySummary" in thread)) {
    return undefined;
  }
  const raw = (thread as { readonly toolkitPolicySummary?: unknown }).toolkitPolicySummary;
  if (raw === undefined) return undefined;
  return Option.getOrUndefined(decodePolicySummary(raw));
}

export interface SelectedDirectToolkitSummary {
  readonly summary: ToolkitPolicySummary | undefined;
  readonly present: boolean;
  readonly source: "detail" | "shell" | "none";
}

/**
 * Selects a direct thread's `toolkitPolicySummary` without falling back to a stale
 * shell copy once the authoritative detail projection (or a strictly newer stream
 * sequence) has removed the field.
 */
export function selectDirectToolkitPolicySummary(input: {
  readonly detail: {
    readonly thread: unknown;
    readonly sequence?: number | undefined;
  } | null;
  readonly shell: {
    readonly source: unknown;
    readonly sequence?: number | undefined;
  } | null;
}): SelectedDirectToolkitSummary {
  const { detail, shell } = input;
  if (detail === null && shell === null) {
    return { summary: undefined, present: false, source: "none" };
  }
  if (detail === null) {
    const summary = readOptionalToolkitPolicySummary(shell!.source);
    return { summary, present: summary !== undefined, source: "shell" };
  }
  if (shell === null) {
    const summary = readOptionalToolkitPolicySummary(detail.thread);
    return { summary, present: summary !== undefined, source: "detail" };
  }
  const detailSummary = readOptionalToolkitPolicySummary(detail.thread);
  const shellSummary = readOptionalToolkitPolicySummary(shell.source);
  const detailSequence = detail.sequence;
  const shellSequence = shell.sequence;
  if (
    detailSequence !== undefined &&
    shellSequence !== undefined &&
    detailSequence > 0 &&
    shellSequence > 0
  ) {
    if (shellSequence > detailSequence) {
      return { summary: shellSummary, present: shellSummary !== undefined, source: "shell" };
    }
    return { summary: detailSummary, present: detailSummary !== undefined, source: "detail" };
  }
  if (
    detailSummary !== undefined &&
    shellSummary !== undefined &&
    shellSummary.revision > detailSummary.revision
  ) {
    return { summary: shellSummary, present: true, source: "shell" };
  }
  return { summary: detailSummary, present: detailSummary !== undefined, source: "detail" };
}

export type NativeChildAttributionThread = Pick<
  OrchestrationV2AppThread,
  "id" | "lineage" | "creationSource"
>;

export type ResolvedThreadToolsTarget =
  | {
      readonly kind: "direct";
      readonly threadId: ThreadId;
      readonly isNativeChild: boolean;
    }
  | {
      readonly kind: "attribution_unavailable";
      readonly isNativeChild: true;
    };

/**
 * Resolves the direct thread whose tool attachment and policy govern this view.
 * Provider-native subagents follow their owning thread's gate rather than their own
 * unattached row; attribution requires positively reaching a non-native ancestor, and
 * a missing or cyclic chain resolves to an explicit unknown state.
 */
export function resolveThreadToolsTarget(input: {
  readonly threadId: ThreadId;
  readonly thread: NativeChildAttributionThread | null | undefined;
  readonly lookupThread?: (threadId: ThreadId) => NativeChildAttributionThread | null | undefined;
}): ResolvedThreadToolsTarget {
  const { threadId, thread, lookupThread } = input;
  if (thread === null || thread === undefined || !isProviderNativeSubagentThread(thread)) {
    return { kind: "direct", threadId, isNativeChild: false };
  }
  const visited = new Set<ThreadId>([threadId, thread.id]);
  let parentId = thread.lineage.parentThreadId;
  while (parentId !== null) {
    if (visited.has(parentId)) {
      return { kind: "attribution_unavailable", isNativeChild: true };
    }
    visited.add(parentId);
    const parent = lookupThread?.(parentId);
    if (parent === undefined || parent === null || parent.id !== parentId) {
      return { kind: "attribution_unavailable", isNativeChild: true };
    }
    if (!isProviderNativeSubagentThread(parent)) {
      return { kind: "direct", threadId: parent.id, isNativeChild: true };
    }
    parentId = parent.lineage.parentThreadId;
  }
  return { kind: "attribution_unavailable", isNativeChild: true };
}

export function resolveDirectToolsReadiness(input: {
  readonly expanded: boolean;
  readonly capability: ThreadToolsCapabilityResolution;
  readonly grant: ThreadToolsGrantResolution;
}): { readonly status: "collapsed" | "loading" | "unsupported" | "forbidden" } | null {
  if (!input.expanded) return { status: "collapsed" };
  if (input.capability === "unknown") return { status: "loading" };
  if (input.capability === "unsupported") return { status: "unsupported" };
  if (input.grant === "unknown") return { status: "loading" };
  if (input.grant === "forbidden") return { status: "forbidden" };
  return null;
}

export function resolveDirectFixtureState(
  fixture: DirectFixture,
  expanded: boolean,
): ThreadToolsReadState {
  const readiness = resolveDirectToolsReadiness({
    expanded,
    capability: fixture.capabilities.threadToolsReadVersion === 1 ? "supported" : "unsupported",
    grant: fixture.permissions.includes(AuthOrchestrationReadScope) ? "granted" : "forbidden",
  });
  return readiness ?? fixture.state;
}

export interface PresentedToolRow {
  readonly name: DirectTool["name"];
  readonly accessLabel: string;
  readonly effectLabel: string;
  readonly destructiveLabel: string | null;
  readonly listingLabel: string;
  readonly serverEvidenceLabel: string;
  readonly callGateLabel: string | null;
  readonly hiddenReasonLabel: string | null;
  readonly requirementsLabel: string | null;
}

export interface PresentedToolGroup {
  readonly id: ThreadToolsGroupId;
  readonly label: string;
  readonly choice: DirectGroup["choice"];
  readonly choiceLabel: string;
  readonly controlLabel: string;
  readonly toolCount: number;
  readonly tools: ReadonlyArray<PresentedToolRow>;
}

export interface PresentedCapabilityRow {
  readonly id: keyof typeof CAPABILITY_ROW_LABELS;
  readonly label: string;
  readonly issuedLabel: string;
  readonly nextLabel: string;
  readonly differs: boolean;
}

export interface PresentedProviderInventory {
  readonly driverLabel: string;
  readonly deliveryLabel: string;
  readonly native: {
    readonly coverageNote: string;
    readonly countLabel: string | null;
    readonly knownNames: ReadonlyArray<string>;
    readonly emptyLabel: string | null;
    readonly truncatedNote: string | null;
  };
  readonly mcp: {
    readonly coverageNote: string;
    readonly emptyLabel: string | null;
    readonly truncatedNote: string | null;
    readonly rows: ReadonlyArray<{
      readonly id: string;
      readonly label: string;
      readonly stateLabel: string;
      readonly sourceLabel: string | null;
      readonly toolCountLabel: string | null;
    }>;
  };
  readonly extensions: {
    readonly coverageNote: string;
    readonly emptyLabel: string | null;
    readonly truncatedNote: string | null;
    readonly activityLabel: string | null;
    readonly rows: ReadonlyArray<{
      readonly id: string;
      readonly label: string;
      readonly stateLabel: string;
    }>;
  };
}

export interface PresentedDirectToolsSnapshot {
  readonly sampledAtLabel: string;
  readonly policyReadOnlyNote: string;
  readonly policyUnavailable: boolean;
  readonly nativeChildNote: string | null;
  readonly offSummaryLabel: string | null;
  readonly restrictedWorkLabel: string;
  readonly attachmentLabel: string;
  readonly capabilities: ReadonlyArray<PresentedCapabilityRow>;
  readonly forgeLabel: string;
  readonly deviceReadinessLabel: string;
  readonly deviceUnavailable: boolean;
  readonly catalogModeLabel: string;
  readonly catalogProvenanceLabel: string;
  readonly catalogListTimeLabel: string | null;
  readonly catalogCaution: string;
  readonly groups: ReadonlyArray<PresentedToolGroup>;
  readonly unknownDescriptorNote: string | null;
  readonly provider: PresentedProviderInventory | null;
}

function formatOffSummary(
  off: ReadonlyArray<ThreadToolsGroupId>,
  unknownOffCount: number,
  resolve: MessageResolver,
): string | null {
  const parts: string[] = off.map((id) => resolve(GROUP_LABELS[id]));
  if (unknownOffCount > 0) {
    parts.push(resolve(msg("{count} unrecognized", { count: unknownOffCount })));
  }
  return parts.length === 0 ? null : parts.join(", ");
}

function formatProviderCoverage(
  coverage: keyof typeof COVERAGE_LABELS,
  observedAt: number | undefined,
  locale: string,
  resolve: MessageResolver,
): string {
  const base = resolve(COVERAGE_LABELS[coverage]);
  const observedTime = observedAt === undefined ? null : tryFormatTimestamp(observedAt, locale);
  return observedTime === null
    ? base
    : resolve(msg("{coverage} · {time}", { coverage: base, time: observedTime }));
}

function presentOwnerProvider(
  provider: DirectProvider,
  locale: string,
  resolve: MessageResolver,
): PresentedProviderInventory {
  const driverLabel =
    provider.driver === "unknown" ? resolve(msg("Unknown")) : DRIVER_LABELS[provider.driver];
  const deliveryLabel = resolve(DELIVERY_LABELS[provider.delivery]);

  const nativeCoverage = provider.native.coverage;
  const nativeEmptyLabel =
    nativeCoverage === "unknown"
      ? resolve(THREAD_TOOLS_COPY.provider_unknown)
      : provider.native.count === 0 && provider.native.knownNames.length === 0
        ? resolve(THREAD_TOOLS_COPY.provider_empty)
        : null;
  const nativeCountLabel =
    provider.native.count === undefined
      ? null
      : nativeCoverage === "partial"
        ? resolve(
            msg(
              "{count, plural, one {{count} entry in provider initialization list (may include MCP)} other {{count} entries in provider initialization list (may include MCP)}}",
              { count: provider.native.count },
            ),
          )
        : resolve(
            msg(
              "{count, plural, one {{count} native tool observed} other {{count} native tools observed}}",
              { count: provider.native.count },
            ),
          );

  const mcpCoverage = provider.mcp.coverage;
  const mcpEmptyLabel =
    mcpCoverage === "unknown"
      ? resolve(THREAD_TOOLS_COPY.provider_unknown)
      : provider.mcp.servers.length === 0
        ? resolve(THREAD_TOOLS_COPY.provider_empty)
        : null;

  const extCoverage = provider.extensions.coverage;
  const extEmptyLabel =
    extCoverage === "unknown" && provider.extensions.activityLineCount === undefined
      ? resolve(THREAD_TOOLS_COPY.provider_unknown)
      : extCoverage !== "unknown" &&
          provider.extensions.plugins.length === 0 &&
          provider.extensions.activityLineCount === undefined
        ? resolve(THREAD_TOOLS_COPY.provider_empty)
        : null;

  return {
    driverLabel,
    deliveryLabel,
    native: {
      coverageNote: formatProviderCoverage(
        nativeCoverage,
        provider.native.observedAt,
        locale,
        resolve,
      ),
      countLabel: nativeCountLabel,
      knownNames: provider.native.knownNames,
      emptyLabel: nativeEmptyLabel,
      truncatedNote:
        provider.native.truncated === true ? resolve(msg("Additional items were omitted.")) : null,
    },
    mcp: {
      coverageNote: formatProviderCoverage(mcpCoverage, provider.mcp.observedAt, locale, resolve),
      emptyLabel: mcpEmptyLabel,
      truncatedNote:
        provider.mcp.truncated === true ? resolve(msg("Additional servers were omitted.")) : null,
      rows: provider.mcp.servers.map((server) => ({
        id: `mcp:${server.ordinal}`,
        label: server.name ?? resolve(msg("Server {ordinal}", { ordinal: server.ordinal })),
        stateLabel: resolve(MCP_SERVER_STATE_LABELS[server.state]),
        sourceLabel:
          server.source === undefined ? null : resolve(MCP_SERVER_SOURCE_LABELS[server.source]),
        toolCountLabel:
          server.toolCount === undefined
            ? null
            : resolve(
                msg("{count, plural, one {{count} tool observed} other {{count} tools observed}}", {
                  count: server.toolCount,
                }),
              ),
      })),
    },
    extensions: {
      coverageNote: formatProviderCoverage(
        extCoverage,
        provider.extensions.observedAt,
        locale,
        resolve,
      ),
      emptyLabel: extEmptyLabel,
      truncatedNote:
        provider.extensions.truncated === true
          ? resolve(msg("Additional extensions were omitted."))
          : null,
      activityLabel:
        provider.extensions.activityLineCount === undefined
          ? null
          : resolve(
              msg(
                "{count, plural, one {{count} extension status row} other {{count} extension status rows}}",
                { count: provider.extensions.activityLineCount },
              ),
            ),
      rows: provider.extensions.plugins.map((plugin) => ({
        id: `ext:${plugin.ordinal}`,
        label: plugin.name ?? resolve(msg("Plugin {ordinal}", { ordinal: plugin.ordinal })),
        stateLabel: resolve(PLUGIN_STATE_LABELS[plugin.state]),
      })),
    },
  };
}

export function presentDirectToolsSnapshot(
  snapshot: ThreadToolsSnapshot,
  locale: string,
  resolve: MessageResolver,
  options?: { readonly isNativeChild?: boolean },
): PresentedDirectToolsSnapshot {
  const capabilityKeys = ["browser", "devices", "backgroundWait"] as const;
  const capabilities: PresentedCapabilityRow[] = capabilityKeys.map((id) => {
    const issued = snapshot.attachment.issued[id];
    const next = snapshot.attachment.nextAttachment[id];
    return {
      id,
      label: resolve(CAPABILITY_ROW_LABELS[id]),
      issuedLabel: resolve(CAPABILITY_LABELS[issued]),
      nextLabel: resolve(CAPABILITY_LABELS[next]),
      // Compare issued and next capabilities only when both sides are known.
      differs: issued !== "unknown" && next !== "unknown" && issued !== next,
    };
  });

  const forgeState = resolve(FORGE_STATE_LABELS[snapshot.forge.state]);
  const forgeObservedTime =
    snapshot.forge.observedAt === undefined
      ? null
      : tryFormatTimestamp(snapshot.forge.observedAt, locale);
  const forgeLabel =
    forgeObservedTime === null
      ? forgeState
      : resolve(
          msg("{state} · Observed {time}", {
            state: forgeState,
            time: forgeObservedTime,
          }),
        );
  const sampledTime = tryFormatTimestamp(snapshot.sampledAt, locale);
  const catalogListTime =
    snapshot.catalog.listReturnedAt === undefined
      ? null
      : tryFormatTimestamp(snapshot.catalog.listReturnedAt, locale);

  return {
    sampledAtLabel:
      sampledTime === null
        ? resolve(msg("Sample time unknown"))
        : resolve(
            msg("Sampled {time}", {
              time: sampledTime,
            }),
          ),
    policyReadOnlyNote: resolve(POLICY_EDIT_LABELS[snapshot.policy.edit]),
    policyUnavailable: snapshot.policy.edit === "unavailable",
    nativeChildNote:
      options?.isNativeChild === true
        ? resolve(msg("Follows the owning thread's read-only tool gate."))
        : null,
    offSummaryLabel: formatOffSummary(
      snapshot.policy.off,
      snapshot.policy.unknownOffCount,
      resolve,
    ),
    restrictedWorkLabel: resolve(RESTRICTED_WORK_LABELS[snapshot.policy.restrictedWork]),
    attachmentLabel: resolve(ATTACHMENT_STATE_LABELS[snapshot.attachment.state]),
    capabilities,
    forgeLabel,
    deviceReadinessLabel: resolve(DEVICE_READINESS_LABELS[snapshot.deviceReadiness]),
    deviceUnavailable: snapshot.deviceReadiness === "unavailable",
    catalogModeLabel: resolve(CATALOG_MODE_LABELS[snapshot.catalog.mode]),
    catalogProvenanceLabel: resolve(CATALOG_PROVENANCE_LABELS[snapshot.catalog.provenance]),
    catalogListTimeLabel:
      catalogListTime === null
        ? null
        : resolve(
            msg("List observed {time}", {
              time: catalogListTime,
            }),
          ),
    catalogCaution: resolve(THREAD_TOOLS_COPY.catalog_unconfirmed),
    groups: snapshot.groups.map((group) => ({
      id: group.id,
      label: resolve(GROUP_LABELS[group.id]),
      choice: group.choice,
      choiceLabel: resolve(GROUP_CHOICE_LABELS[group.choice]),
      controlLabel: resolve(GROUP_CONTROL_LABELS[group.control]),
      toolCount: group.tools.length,
      tools: group.tools.map((tool) => ({
        name: tool.name,
        accessLabel: resolve(TOOL_ACCESS_LABELS[tool.access]),
        effectLabel: resolve(TOOL_EFFECT_LABELS[tool.effect]),
        destructiveLabel: tool.destructiveHint ? resolve(msg("Destructive hint")) : null,
        listingLabel: resolve(PROTOCOL_LISTING_LABELS[tool.protocolListing]),
        serverEvidenceLabel: resolve(SERVER_EVIDENCE_LABELS[tool.serverListEvidence]),
        callGateLabel:
          tool.callGate === undefined ? null : resolve(CALL_GATE_LABELS[tool.callGate]),
        hiddenReasonLabel:
          tool.hiddenReason === undefined ? null : resolve(HIDDEN_REASON_LABELS[tool.hiddenReason]),
        requirementsLabel:
          tool.requires.length === 0
            ? null
            : tool.requires.map((req) => resolve(REQUIREMENT_LABELS[req])).join(", "),
      })),
    })),
    unknownDescriptorNote:
      snapshot.unknownDescriptorCount > 0
        ? resolve(
            msg(
              "{count, plural, one {{count} unrecognized tool or group omitted.} other {{count} unrecognized tools or groups omitted.}}",
              { count: snapshot.unknownDescriptorCount },
            ),
          )
        : null,
    provider:
      snapshot.provider.visibility === "owner"
        ? presentOwnerProvider(snapshot.provider, locale, resolve)
        : null,
  };
}

export interface PresentedLinkedToolsSummary {
  readonly hasSummary: boolean;
  readonly destinationNote: string;
  readonly statusNote: string;
  readonly badgeLabel: string | null;
  readonly offLabels: ReadonlyArray<string>;
  readonly unknownOffNote: string | null;
  readonly restrictedWorkLabel: string | null;
  readonly revisionLabel: string | null;
}

export function presentLinkedToolsSummary(
  summary: ToolkitPolicySummary | undefined,
  environmentLabel: string,
  resolve: MessageResolver,
): PresentedLinkedToolsSummary {
  const destinationNote = resolve(
    msg("Connect to {label} to inspect full thread tools.", { label: environmentLabel }),
  );
  if (summary === undefined) {
    return {
      hasSummary: false,
      destinationNote,
      statusNote: resolve(THREAD_TOOLS_COPY.linked_unknown),
      badgeLabel: null,
      offLabels: [],
      unknownOffNote: null,
      restrictedWorkLabel: null,
      revisionLabel: null,
    };
  }
  const totalOff = summary.off.length + summary.unknownOffCount;
  const badgeLabel =
    totalOff > 0
      ? resolve(msg("{count} off", { count: totalOff }))
      : summary.restrictedWork === "active"
        ? resolve(msg("Restricted"))
        : null;
  return {
    hasSummary: true,
    destinationNote,
    statusNote: resolve(THREAD_TOOLS_COPY.linked_summary),
    badgeLabel,
    offLabels: summary.off.map((id) => resolve(GROUP_LABELS[id])),
    unknownOffNote:
      summary.unknownOffCount > 0
        ? resolve(
            msg(
              "{count, plural, one {{count} unrecognized toolkit is off.} other {{count} unrecognized toolkits are off.}}",
              { count: summary.unknownOffCount },
            ),
          )
        : null,
    restrictedWorkLabel: resolve(RESTRICTED_WORK_LABELS[summary.restrictedWork]),
    revisionLabel: resolve(msg("Revision {revision}", { revision: summary.revision })),
  };
}

export interface PresentedToolsSectionState {
  readonly badgeLabel: string | null;
  readonly banner: { readonly tone: "muted" | "warning" | "danger"; readonly text: string } | null;
  readonly snapshotView: PresentedDirectToolsSnapshot | null;
  readonly linkedView: PresentedLinkedToolsSummary | null;
  readonly isLoading: boolean;
  readonly canRefresh: boolean;
  readonly canRetry: boolean;
}

function summaryBadgeLabel(
  summary: ToolkitPolicySummary | undefined,
  resolve: MessageResolver,
): string | null {
  if (summary === undefined) return null;
  const totalOff = summary.off.length + summary.unknownOffCount;
  if (totalOff > 0) return resolve(msg("{count} off", { count: totalOff }));
  if (summary.restrictedWork === "active") return resolve(msg("Restricted"));
  return null;
}

function snapshotBadgeLabel(snapshot: ThreadToolsSnapshot, resolve: MessageResolver): string {
  if (snapshot.policy.edit === "unavailable") return resolve(msg("Policy unavailable"));
  const totalOff = snapshot.policy.off.length + snapshot.policy.unknownOffCount;
  if (totalOff > 0) return resolve(msg("{count} off", { count: totalOff }));
  if (snapshot.policy.restrictedWork === "active") return resolve(msg("Restricted"));
  return resolve(THREAD_TOOLS_COPY.read_only);
}

export function presentThreadToolsState(
  state: ThreadToolsReadState,
  options: {
    readonly locale: string;
    readonly resolve: MessageResolver;
    readonly expanded?: boolean | undefined;
    readonly collapsedSummary?: ToolkitPolicySummary | undefined;
    readonly environmentLabel?: string | undefined;
    readonly isNativeChild?: boolean | undefined;
    readonly attributionUnavailable?: boolean | undefined;
  },
): PresentedToolsSectionState {
  const { locale, resolve } = options;
  if (options.attributionUnavailable === true) {
    if (options.expanded !== true) {
      return {
        badgeLabel: null,
        banner: null,
        snapshotView: null,
        linkedView: null,
        isLoading: false,
        canRefresh: false,
        canRetry: false,
      };
    }
    return {
      badgeLabel: resolve(msg("Unknown")),
      banner: { tone: "muted", text: resolve(NATIVE_CHILD_ATTRIBUTION_UNAVAILABLE) },
      snapshotView: null,
      linkedView: null,
      isLoading: false,
      canRefresh: false,
      canRetry: false,
    };
  }
  const snapshotOptions =
    options.isNativeChild === undefined ? undefined : { isNativeChild: options.isNativeChild };
  switch (state.status) {
    case "collapsed":
      return {
        badgeLabel: summaryBadgeLabel(options.collapsedSummary, resolve),
        banner: null,
        snapshotView: null,
        linkedView: null,
        isLoading: false,
        canRefresh: false,
        canRetry: false,
      };
    case "unsupported":
      return {
        badgeLabel: resolve(msg("Update required")),
        banner: { tone: "muted", text: resolve(THREAD_TOOLS_COPY.unsupported) },
        snapshotView: null,
        linkedView: null,
        isLoading: false,
        canRefresh: false,
        canRetry: false,
      };
    case "forbidden":
      return {
        badgeLabel: resolve(msg("No access")),
        banner: { tone: "muted", text: resolve(THREAD_TOOLS_COPY.forbidden) },
        snapshotView: null,
        linkedView: null,
        isLoading: false,
        canRefresh: false,
        canRetry: false,
      };
    case "unattributable":
      return {
        badgeLabel: resolve(msg("Unknown")),
        banner: { tone: "muted", text: resolve(THREAD_TOOLS_COPY.unattributable) },
        snapshotView: null,
        linkedView: null,
        isLoading: false,
        canRefresh: false,
        canRetry: false,
      };
    case "loading": {
      const snapshotView =
        state.previous === undefined
          ? null
          : presentDirectToolsSnapshot(state.previous, locale, resolve, snapshotOptions);
      return {
        badgeLabel:
          state.previous === undefined
            ? resolve(msg("Loading"))
            : snapshotBadgeLabel(state.previous, resolve),
        banner: {
          tone: "muted",
          text:
            state.previous === undefined
              ? resolve(THREAD_TOOLS_COPY.loading)
              : resolve(msg("Refreshing thread tools. Showing the previous sample.")),
        },
        snapshotView,
        linkedView: null,
        isLoading: true,
        canRefresh: false,
        canRetry: false,
      };
    }
    case "error": {
      const snapshotView =
        state.previous === undefined
          ? null
          : presentDirectToolsSnapshot(state.previous, locale, resolve, snapshotOptions);
      return {
        badgeLabel:
          state.previous === undefined
            ? resolve(msg("Error"))
            : snapshotBadgeLabel(state.previous, resolve),
        banner: {
          tone: "danger",
          text: `${resolve(THREAD_TOOLS_COPY.read_error)} ${resolve(ERROR_REASON_LABELS[state.reason])}`,
        },
        snapshotView,
        linkedView: null,
        isLoading: false,
        canRefresh: false,
        canRetry: true,
      };
    }
    case "ready":
      return {
        badgeLabel: snapshotBadgeLabel(state.snapshot, resolve),
        banner: null,
        snapshotView: presentDirectToolsSnapshot(state.snapshot, locale, resolve, snapshotOptions),
        linkedView: null,
        isLoading: false,
        canRefresh: true,
        canRetry: false,
      };
    case "stale":
      return {
        badgeLabel: snapshotBadgeLabel(state.snapshot, resolve),
        banner: { tone: "warning", text: resolve(THREAD_TOOLS_COPY.stale) },
        snapshotView: presentDirectToolsSnapshot(state.snapshot, locale, resolve, snapshotOptions),
        linkedView: null,
        isLoading: false,
        canRefresh: true,
        canRetry: false,
      };
    case "linked": {
      const linkedView = presentLinkedToolsSummary(
        state.summary,
        options.environmentLabel ?? resolve(msg("the owning environment")),
        resolve,
      );
      return {
        badgeLabel: linkedView.badgeLabel,
        banner: null,
        snapshotView: null,
        linkedView,
        isLoading: false,
        canRefresh: false,
        canRetry: false,
      };
    }
  }
}

export function describeToolsReadAnnouncement(
  state: ThreadToolsReadState,
  resolve: MessageResolver,
  options?: { readonly attributionUnavailable?: boolean | undefined },
): string | null {
  if (options?.attributionUnavailable === true) {
    return resolve(NATIVE_CHILD_ATTRIBUTION_UNAVAILABLE);
  }
  switch (state.status) {
    case "ready":
      return resolve(
        msg("Tools loaded. {count, plural, one {{count} toolkit} other {{count} toolkits}}.", {
          count: state.snapshot.groups.length,
        }),
      );
    case "stale":
      return resolve(THREAD_TOOLS_COPY.stale);
    case "error":
      return resolve(ERROR_REASON_LABELS[state.reason]);
    case "unsupported":
      return resolve(THREAD_TOOLS_COPY.unsupported);
    case "forbidden":
      return resolve(THREAD_TOOLS_COPY.forbidden);
    case "unattributable":
      return resolve(THREAD_TOOLS_COPY.unattributable);
    case "collapsed":
    case "loading":
    case "linked":
      return null;
  }
}
