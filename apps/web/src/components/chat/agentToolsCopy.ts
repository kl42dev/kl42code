import type { ThreadToolsCopyKey } from "@t3tools/client-runtime/state/thread-tools";
import {
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  type ThreadToolsGroupId,
  type ThreadToolsReadError,
  type ThreadToolsSnapshot,
  type ToolkitPolicySummary,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

const COPY_MESSAGES: Readonly<Record<ThreadToolsCopyKey, string>> = {
  loading: msg("Loading tools…"),
  unsupported: msg("Update this environment's T3 Code server to inspect thread tools."),
  forbidden: msg("This connection does not have permission to inspect thread tools."),
  unattributable: msg(
    "Tool details are unavailable because this provider subagent is not linked to an owning thread.",
  ),
  read_only: msg("Tools are read-only in this release."),
  linked_summary: msg("Showing tool policy summary from the linked thread stream."),
  linked_unknown: msg("Tool settings are unknown from this linked preview."),
  no_attachment: msg("No active T3 tool connection"),
  attachment_unknown: msg("Connection unknown"),
  policy_unavailable: msg(
    "Tool settings could not be verified. Registered groups and connection details are still shown.",
  ),
  provider_unknown: msg("Provider details unavailable"),
  provider_empty: msg("None observed"),
  device_unavailable: msg("Device host is unavailable."),
  catalog_unconfirmed: msg(
    "The setting applies to new calls. The agent may still show an older list.",
  ),
  read_error: msg("Could not read thread tools."),
  stale: msg("Showing an earlier sample. Refresh for the latest tools."),
};

const ERROR_MESSAGES: Readonly<Record<ThreadToolsReadError["reason"], string>> = {
  not_found: msg("This thread is no longer available."),
  unavailable: msg("Thread tools are temporarily unavailable."),
  timeout: msg("Reading thread tools timed out."),
};

const GROUP_LABELS: Readonly<Record<ThreadToolsGroupId, string>> = {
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
};

type SnapshotGroup = ThreadToolsSnapshot["groups"][number];
type SnapshotTool = SnapshotGroup["tools"][number];
type OwnerProvider = Extract<ThreadToolsSnapshot["provider"], { readonly visibility: "owner" }>;

const CALL_GATE_LABELS: Readonly<Record<NonNullable<SnapshotTool["callGate"]>, string>> = {
  toolkit_off: msg("Toolkit off"),
  outside_client: msg("Hidden from outside clients"),
  delegated_child: msg("Unavailable to delegated subagents"),
  links_off: msg("Linked environments off"),
  no_forge: msg("No forge connected"),
  missing_browser: msg("Browser access withheld"),
  missing_devices: msg("Device access withheld"),
  missing_background_wait: msg("Background wait unavailable"),
  policy_unavailable: msg("Policy unavailable"),
  action_blocked: msg("Action blocked"),
  conditional: msg("Conditional at call time"),
  unknown: msg("Unknown"),
};

const HIDDEN_REASON_LABELS: Readonly<Record<NonNullable<SnapshotTool["hiddenReason"]>, string>> = {
  ...CALL_GATE_LABELS,
  not_attached: msg("No active T3 tool connection"),
  regular_client_search: msg("Hidden unless deferred search is active"),
};

const REQUIREMENT_LABELS: Readonly<Record<SnapshotTool["requires"][number], string>> = {
  live_caller: msg("Active thread session"),
  runtime_mode: msg("Compatible runtime mode"),
  link_origin: msg("Matching link origin"),
  browser_host: msg("Browser host ready"),
  device_host: msg("Device host ready"),
  resource_owner: msg("Thread resource ownership"),
  forge_authority: msg("Forge write access"),
  issue_binding: msg("Project issue tracker"),
  action_input: msg("Action-specific arguments"),
  active_run: msg("Active run"),
};

const ACCESS_LABELS: Readonly<Record<SnapshotTool["access"], string>> = {
  read: msg("Read"),
  write: msg("Write"),
  mixed: msg("Read / write"),
};

const EFFECT_LABELS: Readonly<Record<SnapshotTool["effect"], string>> = {
  none: msg("No side effect"),
  passive_state: msg("Updates state"),
  own_run: msg("Affects current run"),
  resource: msg("Changes resource"),
  work: msg("Starts or alters work"),
  depends_on_action: msg("Depends on action"),
};

const PROTOCOL_LISTING_LABELS: Readonly<Record<SnapshotTool["protocolListing"], string>> = {
  listed: msg("Listed"),
  deferred: msg("Deferred"),
  hidden: msg("Hidden"),
  mixed: msg("Mixed"),
  unknown: msg("Unknown"),
};

const SERVER_LIST_EVIDENCE_LABELS: Readonly<Record<SnapshotTool["serverListEvidence"], string>> = {
  included: msg("In server list"),
  omitted: msg("Omitted from server list"),
  mixed: msg("Mixed server list"),
  unknown: msg("Server list unknown"),
};

const GROUP_CHOICE_LABELS: Readonly<Record<SnapshotGroup["choice"], string>> = {
  default: msg("Default"),
  off: msg("Off"),
  unknown: msg("Unknown"),
};

const GROUP_CONTROL_LABELS: Readonly<Record<SnapshotGroup["control"], string>> = {
  switch: msg("Read-only"),
  core: msg("Core"),
  device_upgrade: msg("Host-gated"),
};

const CAPABILITY_STATE_LABELS: Readonly<
  Record<ThreadToolsSnapshot["attachment"]["issued"]["browser"], string>
> = {
  granted: msg("Granted"),
  withheld: msg("Withheld"),
  unknown: msg("Unknown"),
};

const FORGE_STATE_LABELS: Readonly<Record<ThreadToolsSnapshot["forge"]["state"], string>> = {
  available: msg("Available"),
  unavailable: msg("Unavailable"),
  unknown: msg("Unknown"),
};

const DEVICE_READINESS_LABELS: Readonly<Record<ThreadToolsSnapshot["deviceReadiness"], string>> = {
  ready: msg("Ready"),
  needs_setup: msg("Needs setup"),
  unavailable: msg("Unavailable"),
  unknown: msg("Unknown"),
};

const CATALOG_MODE_LABELS: Readonly<Record<ThreadToolsSnapshot["catalog"]["mode"], string>> = {
  plain: msg("Standard list"),
  server_deferred: msg("Deferred (tool search)"),
  mixed: msg("Mixed"),
  unknown: msg("Unknown"),
};

const CATALOG_PROVENANCE_LABELS: Readonly<
  Record<ThreadToolsSnapshot["catalog"]["provenance"], string>
> = {
  server_list: msg("Observed from server list"),
  unknown: msg("Not yet observed"),
};

const POLICY_EDIT_MESSAGES: Readonly<Record<ThreadToolsSnapshot["policy"]["edit"], string>> = {
  read_only: COPY_MESSAGES.read_only,
  peer_origin: msg("Tool settings can only be changed on the owning environment."),
  unsupported: msg("Tool editing is not supported by this environment."),
  unavailable: COPY_MESSAGES.policy_unavailable,
};

const ATTACHMENT_CAPABILITY_LABELS: Readonly<
  Record<"browser" | "devices" | "backgroundWait", string>
> = {
  browser: msg("Browser"),
  devices: msg("Devices"),
  backgroundWait: msg("Background wait"),
};

const ATTACHMENT_CAPABILITY_KEYS = ["browser", "devices", "backgroundWait"] as const;

const COVERAGE_LABELS: Readonly<Record<OwnerProvider["mcp"]["coverage"], string>> = {
  unknown: msg("Unknown"),
  configured: msg("Configured"),
  partial: msg("Partial"),
  observed: msg("Observed"),
};

const DELIVERY_LABELS: Readonly<Record<OwnerProvider["delivery"], string>> = {
  codex_split: msg("Codex split HTTP"),
  claude_search: msg("Claude HTTP with tool search"),
  cursor_turn_config: msg("Cursor per-turn MCP"),
  opencode_managed: msg("OpenCode managed MCP"),
  pi_extension: msg("Pi injected extension"),
  omp_extension: msg("OMP injected extension"),
  acp_http: msg("ACP HTTP"),
  acp_over_acp: msg("MCP over ACP"),
  acp_stdio: msg("ACP stdio bridge"),
  acp_terminal: msg("ACP terminal fallback"),
  muse_config: msg("Muse session MCP"),
  unknown: msg("Unknown"),
};

const MCP_SERVER_STATE_LABELS: Readonly<
  Record<OwnerProvider["mcp"]["servers"][number]["state"], string>
> = {
  configured: msg("Configured"),
  ready: msg("Ready"),
  needs_sign_in: msg("Needs sign-in"),
  failed: msg("Failed"),
  unknown: msg("Unknown"),
};

const MCP_SERVER_SOURCE_LABELS: Readonly<
  Record<NonNullable<OwnerProvider["mcp"]["servers"][number]["source"]>, string>
> = {
  project: msg("Project"),
  user: msg("User"),
  managed: msg("Managed"),
  unknown: msg("Unknown"),
};

const PLUGIN_STATE_LABELS: Readonly<
  Record<OwnerProvider["extensions"]["plugins"][number]["state"], string>
> = {
  enabled: msg("Enabled"),
  disabled: msg("Disabled"),
  unknown: msg("Unknown"),
};

const RESTRICTED_WORK_LABELS: Readonly<
  Record<ThreadToolsSnapshot["policy"]["restrictedWork"], string>
> = {
  active: msg("Active"),
  inactive: msg("None"),
  unknown: msg("Unknown"),
};

const dateFormattersByLocale = new Map<string, Intl.DateTimeFormat>();

function formatTimestamp(epochMs: number, locale: string): string {
  let formatter = dateFormattersByLocale.get(locale);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
    dateFormattersByLocale.set(locale, formatter);
  }
  return formatter.format(epochMs);
}

function describeDriver(driver: OwnerProvider["driver"], resolve: MessageResolver): string {
  return driver === "unknown"
    ? resolve(msg("Unknown"))
    : (PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make(driver)] ?? driver);
}

function describeProviderCollectionEmpty(
  coverage: OwnerProvider["mcp"]["coverage"],
  itemCount: number,
  kind: "native" | "mcp" | "extensions",
  resolve: MessageResolver,
): string | null {
  if (coverage === "unknown") return resolve(COPY_MESSAGES.provider_unknown);
  if (itemCount > 0) return null;
  if (kind === "native") {
    return coverage === "observed"
      ? resolve(msg("No native tools observed."))
      : resolve(msg("No native tools reported."));
  }
  if (kind === "mcp") {
    return coverage === "configured"
      ? resolve(msg("No provider MCP servers configured."))
      : coverage === "observed"
        ? resolve(msg("No provider MCP servers observed."))
        : resolve(msg("No provider MCP servers reported."));
  }
  return coverage === "configured"
    ? resolve(msg("No extensions configured."))
    : coverage === "observed"
      ? resolve(msg("No extensions observed."))
      : resolve(msg("No extensions reported."));
}

function formatUnknownOffNotice(count: number, resolve: MessageResolver): string | null {
  if (count <= 0) return null;
  return resolve(
    msg(
      "{count, plural, one {{count} other saved group is off (newer server version).} other {{count} other saved groups are off (newer server version).}}",
      { count },
    ),
  );
}

export interface PresentedThreadToolsCapabilityDiff {
  readonly key: "browser" | "devices" | "backgroundWait";
  readonly label: string;
  readonly issuedLabel: string;
  readonly nextAttachmentLabel: string;
}

export interface PresentedThreadToolsTool {
  readonly name: SnapshotTool["name"];
  readonly access: SnapshotTool["access"];
  readonly accessLabel: string;
  readonly effect: SnapshotTool["effect"];
  readonly effectLabel: string;
  readonly destructiveHint: boolean;
  readonly destructiveLabel: string | null;
  readonly protocolListing: SnapshotTool["protocolListing"];
  readonly protocolListingLabel: string;
  readonly serverListEvidence: SnapshotTool["serverListEvidence"];
  readonly serverListEvidenceLabel: string;
  readonly callGate: SnapshotTool["callGate"];
  readonly callGateLabel: string | null;
  readonly hiddenReason: SnapshotTool["hiddenReason"];
  readonly hiddenReasonLabel: string | null;
  readonly requires: ReadonlyArray<{
    readonly key: SnapshotTool["requires"][number];
    readonly label: string;
  }>;
}

export interface PresentedThreadToolsGroup {
  readonly id: ThreadToolsGroupId;
  readonly label: string;
  readonly choice: SnapshotGroup["choice"];
  readonly choiceLabel: string;
  readonly control: SnapshotGroup["control"];
  readonly controlLabel: string;
  readonly toolCount: number;
  readonly tools: ReadonlyArray<PresentedThreadToolsTool>;
}

export interface PresentedThreadToolsOwnerProvider {
  readonly driverLabel: string;
  readonly deliveryLabel: string;
  readonly native: {
    readonly coverage: OwnerProvider["native"]["coverage"];
    readonly coverageLabel: string;
    readonly observedAtLabel: string | null;
    readonly countNote: string | null;
    readonly truncatedNote: string | null;
    readonly knownNamesLabel: string;
    readonly knownNames: ReadonlyArray<string>;
    readonly emptyNotice: string | null;
  };
  readonly mcp: {
    readonly coverage: OwnerProvider["mcp"]["coverage"];
    readonly coverageLabel: string;
    readonly observedAtLabel: string | null;
    readonly truncatedNote: string | null;
    readonly emptyNotice: string | null;
    readonly servers: ReadonlyArray<{
      readonly ordinal: number;
      readonly displayName: string;
      readonly state: OwnerProvider["mcp"]["servers"][number]["state"];
      readonly stateLabel: string;
      readonly sourceLabel: string | null;
      readonly toolCountLabel: string | null;
    }>;
  };
  readonly extensions: {
    readonly coverage: OwnerProvider["extensions"]["coverage"];
    readonly coverageLabel: string;
    readonly observedAtLabel: string | null;
    readonly truncatedNote: string | null;
    readonly emptyNotice: string | null;
    readonly activityLineCountLabel: string | null;
    readonly plugins: ReadonlyArray<{
      readonly ordinal: number;
      readonly displayName: string;
      readonly state: OwnerProvider["extensions"]["plugins"][number]["state"];
      readonly stateLabel: string;
    }>;
  };
}

export interface PresentedThreadToolsSnapshot {
  readonly sampledAtLabel: string;
  readonly attachmentGeneration: number;
  readonly policy: {
    readonly revision: number;
    readonly offGroups: ReadonlyArray<{ readonly id: ThreadToolsGroupId; readonly label: string }>;
    readonly unknownOffCount: number;
    readonly unknownOffNotice: string | null;
    readonly restrictedWork: ThreadToolsSnapshot["policy"]["restrictedWork"];
    readonly restrictedWorkLabel: string;
    readonly edit: ThreadToolsSnapshot["policy"]["edit"];
    readonly editNotice: string;
  };
  readonly attachment: {
    readonly state: ThreadToolsSnapshot["attachment"]["state"];
    readonly label: string;
    readonly issued: ReadonlyArray<{
      readonly key: "browser" | "devices" | "backgroundWait";
      readonly label: string;
      readonly state: ThreadToolsSnapshot["attachment"]["issued"]["browser"];
      readonly stateLabel: string;
    }>;
    readonly nextAttachment: ReadonlyArray<{
      readonly key: "browser" | "devices" | "backgroundWait";
      readonly label: string;
      readonly state: ThreadToolsSnapshot["attachment"]["nextAttachment"]["browser"];
      readonly stateLabel: string;
    }>;
    readonly nextAttachmentDiffs: ReadonlyArray<PresentedThreadToolsCapabilityDiff>;
  };
  readonly forge: {
    readonly state: ThreadToolsSnapshot["forge"]["state"];
    readonly label: string;
    readonly observedAtLabel: string | null;
  };
  readonly deviceReadiness: {
    readonly state: ThreadToolsSnapshot["deviceReadiness"];
    readonly label: string;
    readonly notice: string | null;
  };
  readonly catalog: {
    readonly mode: ThreadToolsSnapshot["catalog"]["mode"];
    readonly modeLabel: string;
    readonly provenance: ThreadToolsSnapshot["catalog"]["provenance"];
    readonly provenanceLabel: string;
    readonly listReturnedAtLabel: string | null;
    readonly caution: string;
  };
  readonly unknownDescriptorCount: number;
  readonly unknownDescriptorNotice: string | null;
  readonly groups: ReadonlyArray<PresentedThreadToolsGroup>;
  /** Null when `snapshot.provider.visibility === "restricted"` (non-owner roles). */
  readonly provider: PresentedThreadToolsOwnerProvider | null;
}

export interface PresentedLinkedThreadTools {
  readonly hasSummary: boolean;
  readonly notice: string;
  readonly destinationNote: string | null;
  readonly summary: {
    readonly revision: number;
    readonly offGroups: ReadonlyArray<{ readonly id: ThreadToolsGroupId; readonly label: string }>;
    readonly unknownOffCount: number;
    readonly unknownOffNotice: string | null;
    readonly restrictedWork: ToolkitPolicySummary["restrictedWork"];
    readonly restrictedWorkLabel: string;
  } | null;
}

export function describeThreadToolsCopy(
  key: ThreadToolsCopyKey,
  resolve: MessageResolver = m,
): string {
  return resolve(COPY_MESSAGES[key]);
}

export function describeThreadToolsError(
  reason: ThreadToolsReadError["reason"],
  resolve: MessageResolver = m,
): string {
  return resolve(ERROR_MESSAGES[reason]);
}

function presentOwnerProvider(
  provider: OwnerProvider,
  locale: string,
  resolve: MessageResolver,
): PresentedThreadToolsOwnerProvider {
  const truncatedNoteText = resolve(msg("List truncated to fit snapshot limit."));
  const nativeCount = provider.native.count;
  const nativeCountNote =
    nativeCount === undefined
      ? null
      : provider.native.coverage === "observed"
        ? resolve(
            msg(
              "{count, plural, one {{count} native tool observed} other {{count} native tools observed}}",
              { count: nativeCount },
            ),
          )
        : resolve(
            msg(
              "{count, plural, one {{count} entry in provider init list (may include MCP tools)} other {{count} entries in provider init list (may include MCP tools)}}",
              { count: nativeCount },
            ),
          );
  const nativeItemCount = provider.native.knownNames.length + (nativeCount ?? 0);
  const extensionsItemCount =
    provider.extensions.plugins.length + (provider.extensions.activityLineCount ?? 0);

  return {
    driverLabel: describeDriver(provider.driver, resolve),
    deliveryLabel: resolve(DELIVERY_LABELS[provider.delivery]),
    native: {
      coverage: provider.native.coverage,
      coverageLabel: resolve(COVERAGE_LABELS[provider.native.coverage]),
      observedAtLabel:
        provider.native.observedAt === undefined
          ? null
          : formatTimestamp(provider.native.observedAt, locale),
      countNote: nativeCountNote,
      truncatedNote: provider.native.truncated === true ? truncatedNoteText : null,
      knownNamesLabel: resolve(msg("Reported familiar names")),
      knownNames: provider.native.knownNames,
      emptyNotice: describeProviderCollectionEmpty(
        provider.native.coverage,
        nativeItemCount,
        "native",
        resolve,
      ),
    },
    mcp: {
      coverage: provider.mcp.coverage,
      coverageLabel: resolve(COVERAGE_LABELS[provider.mcp.coverage]),
      observedAtLabel:
        provider.mcp.observedAt === undefined
          ? null
          : formatTimestamp(provider.mcp.observedAt, locale),
      truncatedNote: provider.mcp.truncated === true ? truncatedNoteText : null,
      emptyNotice: describeProviderCollectionEmpty(
        provider.mcp.coverage,
        provider.mcp.servers.length,
        "mcp",
        resolve,
      ),
      servers: provider.mcp.servers.map((server) => ({
        ordinal: server.ordinal,
        displayName: server.name ?? resolve(msg("Server {ordinal}", { ordinal: server.ordinal })),
        state: server.state,
        stateLabel: resolve(MCP_SERVER_STATE_LABELS[server.state]),
        sourceLabel:
          server.source === undefined ? null : resolve(MCP_SERVER_SOURCE_LABELS[server.source]),
        toolCountLabel:
          server.toolCount === undefined
            ? null
            : resolve(
                msg("{count, plural, one {{count} observed tool} other {{count} observed tools}}", {
                  count: server.toolCount,
                }),
              ),
      })),
    },
    extensions: {
      coverage: provider.extensions.coverage,
      coverageLabel: resolve(COVERAGE_LABELS[provider.extensions.coverage]),
      observedAtLabel:
        provider.extensions.observedAt === undefined
          ? null
          : formatTimestamp(provider.extensions.observedAt, locale),
      truncatedNote: provider.extensions.truncated === true ? truncatedNoteText : null,
      emptyNotice: describeProviderCollectionEmpty(
        provider.extensions.coverage,
        extensionsItemCount,
        "extensions",
        resolve,
      ),
      activityLineCountLabel:
        provider.extensions.activityLineCount === undefined
          ? null
          : resolve(
              msg(
                "{count, plural, one {{count} extension activity line} other {{count} extension activity lines}}",
                { count: provider.extensions.activityLineCount },
              ),
            ),
      plugins: provider.extensions.plugins.map((plugin) => ({
        ordinal: plugin.ordinal,
        displayName: plugin.name ?? resolve(msg("Plugin {ordinal}", { ordinal: plugin.ordinal })),
        state: plugin.state,
        stateLabel: resolve(PLUGIN_STATE_LABELS[plugin.state]),
      })),
    },
  };
}

export function presentThreadToolsSnapshot(
  snapshot: ThreadToolsSnapshot,
  locale: string,
  resolve: MessageResolver = m,
): PresentedThreadToolsSnapshot {
  const attachmentLabel =
    snapshot.attachment.state === "attached"
      ? resolve(msg("Connected"))
      : snapshot.attachment.state === "unattached"
        ? resolve(COPY_MESSAGES.no_attachment)
        : resolve(COPY_MESSAGES.attachment_unknown);

  const issued = ATTACHMENT_CAPABILITY_KEYS.map((key) => {
    const state = snapshot.attachment.issued[key];
    return {
      key,
      label: resolve(ATTACHMENT_CAPABILITY_LABELS[key]),
      state,
      stateLabel: resolve(CAPABILITY_STATE_LABELS[state]),
    };
  });
  const nextAttachment = ATTACHMENT_CAPABILITY_KEYS.map((key) => {
    const state = snapshot.attachment.nextAttachment[key];
    return {
      key,
      label: resolve(ATTACHMENT_CAPABILITY_LABELS[key]),
      state,
      stateLabel: resolve(CAPABILITY_STATE_LABELS[state]),
    };
  });
  // Compare issued against nextAttachment only when both sides are known.
  const nextAttachmentDiffs: Array<PresentedThreadToolsCapabilityDiff> = [];
  for (const key of ATTACHMENT_CAPABILITY_KEYS) {
    const issuedState = snapshot.attachment.issued[key];
    const nextState = snapshot.attachment.nextAttachment[key];
    if (issuedState !== "unknown" && nextState !== "unknown" && issuedState !== nextState) {
      nextAttachmentDiffs.push({
        key,
        label: resolve(ATTACHMENT_CAPABILITY_LABELS[key]),
        issuedLabel: resolve(CAPABILITY_STATE_LABELS[issuedState]),
        nextAttachmentLabel: resolve(CAPABILITY_STATE_LABELS[nextState]),
      });
    }
  }

  return {
    sampledAtLabel: formatTimestamp(snapshot.sampledAt, locale),
    attachmentGeneration: snapshot.attachmentGeneration,
    policy: {
      revision: snapshot.policy.revision,
      offGroups: snapshot.policy.off.map((id) => ({ id, label: resolve(GROUP_LABELS[id]) })),
      unknownOffCount: snapshot.policy.unknownOffCount,
      unknownOffNotice: formatUnknownOffNotice(snapshot.policy.unknownOffCount, resolve),
      restrictedWork: snapshot.policy.restrictedWork,
      restrictedWorkLabel: resolve(RESTRICTED_WORK_LABELS[snapshot.policy.restrictedWork]),
      edit: snapshot.policy.edit,
      editNotice: resolve(POLICY_EDIT_MESSAGES[snapshot.policy.edit]),
    },
    attachment: {
      state: snapshot.attachment.state,
      label: attachmentLabel,
      issued,
      nextAttachment,
      nextAttachmentDiffs,
    },
    forge: {
      state: snapshot.forge.state,
      label: resolve(FORGE_STATE_LABELS[snapshot.forge.state]),
      observedAtLabel:
        snapshot.forge.observedAt === undefined
          ? null
          : formatTimestamp(snapshot.forge.observedAt, locale),
    },
    deviceReadiness: {
      state: snapshot.deviceReadiness,
      label: resolve(DEVICE_READINESS_LABELS[snapshot.deviceReadiness]),
      notice:
        snapshot.deviceReadiness === "unavailable"
          ? resolve(COPY_MESSAGES.device_unavailable)
          : null,
    },
    catalog: {
      mode: snapshot.catalog.mode,
      modeLabel: resolve(CATALOG_MODE_LABELS[snapshot.catalog.mode]),
      provenance: snapshot.catalog.provenance,
      provenanceLabel: resolve(CATALOG_PROVENANCE_LABELS[snapshot.catalog.provenance]),
      listReturnedAtLabel:
        snapshot.catalog.listReturnedAt === undefined
          ? null
          : formatTimestamp(snapshot.catalog.listReturnedAt, locale),
      caution: resolve(COPY_MESSAGES.catalog_unconfirmed),
    },
    unknownDescriptorCount: snapshot.unknownDescriptorCount,
    unknownDescriptorNotice:
      snapshot.unknownDescriptorCount > 0
        ? resolve(
            msg(
              "{count, plural, one {{count} newer tool or group was omitted by this client.} other {{count} newer tools or groups were omitted by this client.}}",
              { count: snapshot.unknownDescriptorCount },
            ),
          )
        : null,
    groups: snapshot.groups.map((group) => ({
      id: group.id,
      label: resolve(GROUP_LABELS[group.id]),
      choice: group.choice,
      choiceLabel: resolve(GROUP_CHOICE_LABELS[group.choice]),
      control: group.control,
      controlLabel: resolve(GROUP_CONTROL_LABELS[group.control]),
      toolCount: group.tools.length,
      tools: group.tools.map((tool) => ({
        name: tool.name,
        access: tool.access,
        accessLabel: resolve(ACCESS_LABELS[tool.access]),
        effect: tool.effect,
        effectLabel: resolve(EFFECT_LABELS[tool.effect]),
        destructiveHint: tool.destructiveHint,
        destructiveLabel: tool.destructiveHint ? resolve(msg("Destructive")) : null,
        protocolListing: tool.protocolListing,
        protocolListingLabel: resolve(PROTOCOL_LISTING_LABELS[tool.protocolListing]),
        serverListEvidence: tool.serverListEvidence,
        serverListEvidenceLabel: resolve(SERVER_LIST_EVIDENCE_LABELS[tool.serverListEvidence]),
        callGate: tool.callGate,
        callGateLabel:
          tool.callGate === undefined ? null : resolve(CALL_GATE_LABELS[tool.callGate]),
        hiddenReason: tool.hiddenReason,
        hiddenReasonLabel:
          tool.hiddenReason === undefined ? null : resolve(HIDDEN_REASON_LABELS[tool.hiddenReason]),
        requires: tool.requires.map((requirement) => ({
          key: requirement,
          label: resolve(REQUIREMENT_LABELS[requirement]),
        })),
      })),
    })),
    provider:
      snapshot.provider.visibility === "owner"
        ? presentOwnerProvider(snapshot.provider, locale, resolve)
        : null,
  };
}

export function presentLinkedThreadTools(
  summary: ToolkitPolicySummary | undefined,
  destinationLabel: string | undefined,
  resolve: MessageResolver = m,
): PresentedLinkedThreadTools {
  const trimmedLabel = destinationLabel?.trim();
  const destinationNote =
    trimmedLabel !== undefined && trimmedLabel.length > 0
      ? resolve(
          msg("Open this thread on {label} to inspect full tool details.", {
            label: trimmedLabel,
          }),
        )
      : null;

  if (summary === undefined) {
    return {
      hasSummary: false,
      notice: resolve(COPY_MESSAGES.linked_unknown),
      destinationNote,
      summary: null,
    };
  }

  return {
    hasSummary: true,
    notice: resolve(COPY_MESSAGES.linked_summary),
    destinationNote,
    summary: {
      revision: summary.revision,
      offGroups: summary.off.map((id) => ({ id, label: resolve(GROUP_LABELS[id]) })),
      unknownOffCount: summary.unknownOffCount,
      unknownOffNotice: formatUnknownOffNotice(summary.unknownOffCount, resolve),
      restrictedWork: summary.restrictedWork,
      restrictedWorkLabel: resolve(RESTRICTED_WORK_LABELS[summary.restrictedWork]),
    },
  };
}
