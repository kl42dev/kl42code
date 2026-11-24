import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  EnvironmentId,
  ThreadId,
  type AuthEnvironmentScope,
  type ThreadToolsReadCapabilities,
  type ThreadToolsReadError,
  type ThreadToolsSnapshot,
  type ToolkitPolicySummary,
} from "@t3tools/contracts";
import { TEAM_HOST_PERMISSIONS } from "@t3tools/contracts/teamHostAccess";

export type ThreadToolsReadRole =
  | "direct_owner"
  | "scoped_direct"
  | "team_viewer"
  | "team_operator";

interface ThreadToolsReadTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export interface ThreadToolsReadKey extends ThreadToolsReadTarget {
  readonly grantGeneration: number;
  readonly attachmentGeneration?: number;
  readonly revision?: number;
  readonly requestGeneration: number;
}

export interface ThreadToolsOwnerAttribution {
  readonly kind: "owning_thread";
  readonly ownerThreadId: ThreadId;
  readonly ownerTitle?: string;
}

export type ThreadToolsReadErrorReason = ThreadToolsReadError["reason"] | "permission_check_failed";

export type ThreadToolsReadState =
  | { readonly status: "collapsed" | "unsupported" | "forbidden" | "unattributable" }
  | {
      readonly status: "loading";
      readonly previous?: ThreadToolsSnapshot;
      readonly attribution?: ThreadToolsOwnerAttribution;
    }
  | {
      readonly status: "ready" | "stale";
      readonly snapshot: ThreadToolsSnapshot;
      readonly attribution?: ThreadToolsOwnerAttribution;
    }
  | {
      readonly status: "error";
      readonly reason: ThreadToolsReadErrorReason;
      readonly previous?: ThreadToolsSnapshot;
      readonly attribution?: ThreadToolsOwnerAttribution;
    }
  | { readonly status: "linked"; readonly summary?: ToolkitPolicySummary };

export type ThreadToolsCopyKey =
  | "loading"
  | "unsupported"
  | "forbidden"
  | "unattributable"
  | "read_only"
  | "linked_summary"
  | "linked_unknown"
  | "no_attachment"
  | "attachment_unknown"
  | "policy_unavailable"
  | "provider_unknown"
  | "provider_empty"
  | "device_unavailable"
  | "catalog_unconfirmed"
  | "read_error"
  | "stale";

export type ThreadToolsReadFixture =
  | (ThreadToolsReadTarget & {
      readonly target: "direct";
      readonly role: ThreadToolsReadRole;
      readonly capabilities: ThreadToolsReadCapabilities;
      readonly permissions: ReadonlyArray<AuthEnvironmentScope>;
      readonly state: Exclude<ThreadToolsReadState, { readonly status: "linked" }>;
    })
  | (ThreadToolsReadTarget & {
      readonly target: "linked";
      readonly state: Extract<ThreadToolsReadState, { readonly status: "linked" }>;
    });

const target = {
  environmentId: EnvironmentId.make("tools-owner"),
  threadId: ThreadId.make("thread-tools-fixture"),
};
const sampledAt = 1_700_000_000_000;
const owner = {
  ...target,
  target: "direct",
  role: "direct_owner",
  capabilities: { threadToolsReadVersion: 1 },
  permissions: AuthStandardClientScopes,
} as const;
const browserTool = {
  name: "preview_status",
  access: "read",
  effect: "none",
  destructiveHint: false,
  protocolListing: "listed",
  serverListEvidence: "included",
  callGate: "conditional",
  requires: ["browser_host"],
} as const;
const ownerWarm = {
  version: 1,
  threadId: target.threadId,
  sampledAt,
  attachmentGeneration: 4,
  policy: {
    revision: 0,
    off: [],
    unknownOffCount: 0,
    restrictedWork: "inactive",
    edit: "read_only",
  },
  attachment: {
    state: "attached",
    issued: { browser: "granted", devices: "granted", backgroundWait: "unknown" },
    nextAttachment: { browser: "granted", devices: "granted", backgroundWait: "withheld" },
  },
  forge: { state: "available", observedAt: sampledAt },
  deviceReadiness: "ready",
  catalog: {
    mode: "server_deferred",
    listReturnedAt: sampledAt,
    provenance: "server_list",
    model: "unconfirmed",
  },
  groups: [
    { id: "browser", control: "switch", choice: "default", tools: [browserTool] },
    {
      id: "devices",
      control: "device_upgrade",
      choice: "default",
      tools: [
        {
          ...browserTool,
          name: "device_list",
          requires: ["device_host"],
          protocolListing: "deferred",
          serverListEvidence: "omitted",
        },
      ],
    },
  ],
  provider: {
    visibility: "owner",
    driver: "claudeAgent",
    delivery: "claude_search",
    native: {
      coverage: "partial",
      observedAt: sampledAt,
      count: 12,
      truncated: false,
      knownNames: ["read", "glob"],
    },
    mcp: {
      coverage: "partial",
      observedAt: sampledAt,
      servers: [
        {
          ordinal: 1,
          state: "ready",
          source: "project",
          toolCount: 3,
          name: "@scope/name:connector",
        },
        { ordinal: 2, state: "unknown" },
      ],
    },
    extensions: {
      coverage: "configured",
      plugins: [{ ordinal: 1, state: "enabled", name: "plugin@marketplace" }],
    },
  },
  unknownDescriptorCount: 0,
} as const satisfies ThreadToolsSnapshot;
const restricted = { ...ownerWarm, provider: { visibility: "restricted" } } as const;
const unknownCapabilities = {
  browser: "unknown",
  devices: "unknown",
  backgroundWait: "unknown",
} as const;
const unknownCatalog = { mode: "unknown", provenance: "unknown", model: "unconfirmed" } as const;
const summary = {
  version: 1,
  revision: 2,
  off: ["browser"],
  unknownOffCount: 1,
  restrictedWork: "active",
} as const satisfies ToolkitPolicySummary;
const revisionTwo = {
  ...ownerWarm,
  sampledAt: sampledAt + 1,
  policy: {
    ...ownerWarm.policy,
    revision: summary.revision,
    off: summary.off,
    unknownOffCount: summary.unknownOffCount,
    restrictedWork: summary.restrictedWork,
  },
  catalog: unknownCatalog,
  groups: ownerWarm.groups.map((group) => ({
    ...group,
    choice: group.id === "browser" ? "off" : group.choice,
    tools: group.tools.map(({ callGate: _, ...tool }) => ({
      ...tool,
      protocolListing: "unknown",
      serverListEvidence: "unknown",
    })),
  })),
} as const satisfies ThreadToolsSnapshot;

export const threadToolsReadFixtures = {
  unsupported: { ...owner, capabilities: {}, state: { status: "unsupported" } },
  withoutReadScope: {
    ...owner,
    role: "scoped_direct",
    permissions: [AuthDiagnosticsReadScope],
    state: { status: "forbidden" },
  },
  stopped: {
    ...owner,
    state: {
      status: "ready",
      snapshot: {
        ...ownerWarm,
        attachmentGeneration: 5,
        attachment: {
          state: "unattached",
          issued: unknownCapabilities,
          nextAttachment: ownerWarm.attachment.nextAttachment,
        },
        forge: { state: "unknown" },
        deviceReadiness: "unknown",
        catalog: unknownCatalog,
        groups: ownerWarm.groups.map((group) => ({
          ...group,
          tools: group.tools.map(({ callGate: _, ...tool }) => ({
            ...tool,
            protocolListing: "hidden",
            hiddenReason: "not_attached",
            serverListEvidence: "unknown",
          })),
        })),
        provider: {
          visibility: "owner",
          driver: "claudeAgent",
          delivery: "unknown",
          native: { coverage: "unknown", knownNames: [] },
          mcp: { coverage: "unknown", servers: [] },
          extensions: { coverage: "unknown", plugins: [] },
        },
      },
    },
  },
  ownerWarm: { ...owner, state: { status: "ready", snapshot: ownerWarm } },
  scopedDirect: {
    ...owner,
    role: "scoped_direct",
    permissions: [AuthOrchestrationReadScope],
    state: { status: "ready", snapshot: restricted },
  },
  teamViewer: {
    ...owner,
    role: "team_viewer",
    permissions: TEAM_HOST_PERMISSIONS.viewer,
    state: { status: "ready", snapshot: restricted },
  },
  teamOperator: {
    ...owner,
    role: "team_operator",
    permissions: TEAM_HOST_PERMISSIONS["trusted-operator"],
    state: { status: "ready", snapshot: restricted },
  },
  linked: { ...target, target: "linked", state: { status: "linked", summary } },
  olderPeer: { ...target, target: "linked", state: { status: "linked" } },
  policyError: {
    ...owner,
    state: {
      status: "ready",
      snapshot: {
        ...ownerWarm,
        policy: { ...ownerWarm.policy, restrictedWork: "unknown", edit: "unavailable" },
        groups: ownerWarm.groups.map((group) => ({ ...group, choice: "unknown" })),
      },
    },
  },
  readTimeout: { ...owner, state: { status: "error", reason: "timeout" } },
  deviceUnavailable: {
    ...owner,
    state: { status: "ready", snapshot: { ...ownerWarm, deviceReadiness: "unavailable" } },
  },
  stale: { ...owner, state: { status: "stale", snapshot: ownerWarm } },
} as const satisfies Readonly<Record<string, ThreadToolsReadFixture>>;

const { unknownDescriptorCount: _, ...ownerWire } = ownerWarm;
export const threadToolsFutureDescriptorFixture = {
  wire: {
    ...ownerWire,
    groups: [
      { id: "futureGroup", tools: [{ name: "future_group_tool" }] },
      { ...ownerWire.groups[0], tools: [{ name: "future_browser_tool" }, browserTool] },
      ownerWire.groups[1],
    ],
  },
  expected: { ...ownerWarm, unknownDescriptorCount: 2 },
} as const;

export const threadToolsRevisionFixture = {
  previous: {
    key: {
      ...target,
      grantGeneration: 1,
      attachmentGeneration: 4,
      revision: 0,
      requestGeneration: 1,
    },
    snapshot: ownerWarm,
  },
  current: {
    key: {
      ...target,
      grantGeneration: 1,
      attachmentGeneration: 4,
      revision: 2,
      requestGeneration: 2,
    },
    snapshot: revisionTwo,
  },
} as const satisfies Record<
  "previous" | "current",
  { readonly key: ThreadToolsReadKey; readonly snapshot: ThreadToolsSnapshot }
>;
