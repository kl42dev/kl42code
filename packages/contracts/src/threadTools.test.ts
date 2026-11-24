import { describe, expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  v2Projection,
  v2ThreadShell,
} from "../../client-runtime/src/state/orchestrationV2TestFixtures.ts";
import {
  threadToolsFutureDescriptorFixture,
  threadToolsReadFixtures,
  threadToolsRevisionFixture,
} from "../../client-runtime/src/state/threadToolsFixtures.ts";
import {
  ExecutionEnvironmentCapabilities,
  ForwardCompatibleOptional,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ThreadShellJson,
  THREAD_TOOLS_READ_METHOD,
  ThreadId,
  ThreadToolsGroupId,
  ThreadToolsProviderName,
  ThreadToolsReadCapabilities,
  ThreadToolsReadError,
  ThreadToolsReadInput,
  ThreadToolsSnapshot,
  ThreadToolsToolName,
  ToolkitPolicySummary,
} from "./index.ts";

const browserStatus = {
  name: "preview_status",
  access: "read",
  effect: "none",
  destructiveHint: false,
  protocolListing: "listed",
  serverListEvidence: "included",
  callGate: "conditional",
  requires: ["browser_host"],
} as const;

const summary = {
  version: 1,
  revision: 2,
  off: ["linkedEnvironments"],
  unknownOffCount: 0,
  restrictedWork: "active",
} as const;

const wire = {
  version: 1,
  threadId: "thread-tools-test",
  sampledAt: 1_700_000_000_000,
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
    issued: { browser: "granted", devices: "withheld", backgroundWait: "unknown" },
    nextAttachment: { browser: "granted", devices: "granted", backgroundWait: "unknown" },
  },
  forge: { state: "unknown" },
  deviceReadiness: "unavailable",
  catalog: {
    mode: "mixed",
    listReturnedAt: 1_699_999_999_999,
    provenance: "server_list",
    model: "unconfirmed",
  },
  groups: [{ id: "browser", control: "switch", choice: "default", tools: [browserStatus] }],
  provider: { visibility: "restricted" },
} as const;

const ownerProvider = {
  visibility: "owner",
  driver: "claudeAgent",
  delivery: "claude_search",
  native: {
    coverage: "partial",
    count: 20,
    observedAt: wire.sampledAt,
    knownNames: ["read", "glob"],
  },
  mcp: {
    coverage: "configured",
    servers: [
      { ordinal: 1, name: "@scope/name:connector", state: "configured", source: "project" },
    ],
  },
  extensions: { coverage: "observed", plugins: [], observedAt: wire.sampledAt },
} as const;

const decodeRequest = Schema.decodeUnknownSync(ThreadToolsReadInput);
const decodeSnapshot = Schema.decodeUnknownSync(ThreadToolsSnapshot);
const encodeSnapshot = Schema.encodeSync(ThreadToolsSnapshot);
const decodeProviderName = Schema.decodeSync(ThreadToolsProviderName);
const decodeProviderNameOption = Schema.decodeOption(ThreadToolsProviderName);
const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

describe("thread Tools read contract", () => {
  it("takes only a thread ID from the authenticated connection", () => {
    expect(THREAD_TOOLS_READ_METHOD).toBe("orchestration.readThreadTools");
    expect(
      decodeRequest({
        threadId: "thread-tools-test",
        environmentId: "other",
        includeProvider: true,
      }),
    ).toEqual({
      threadId: "thread-tools-test",
    });
    expect(() => decodeRequest({ threadId: " " })).toThrow();
  });

  it("round-trips closed, role-safe reads through the RPC exit codec", () => {
    const codec = Schema.toCodecJson(
      Schema.Exit(ThreadToolsSnapshot, ThreadToolsReadError, Schema.Never),
    );
    const decode = Schema.decodeUnknownSync(codec);
    const encode = Schema.encodeSync(codec);
    const ownerWire = { ...wire, provider: ownerProvider };
    const ownerExit = { _tag: "Success", value: ownerWire };
    expect(decode(ownerExit)).toEqual(Exit.succeed({ ...ownerWire, unknownDescriptorCount: 0 }));
    expect(encode(decode(ownerExit))).toEqual(ownerExit);

    const narrowWire = {
      ...wire,
      provider: { ...ownerProvider, visibility: "restricted" },
      argv: ["fixture-only"],
    };
    expect(encode(decode({ _tag: "Success", value: narrowWire }))).toEqual({
      _tag: "Success",
      value: wire,
    });
  });

  it("decodes the full v1 policy.edit vocabulary while emitting only read-only states", () => {
    const readOnlyStates = ["read_only", "peer_origin", "unsupported", "unavailable"] as const;
    for (const edit of readOnlyStates) {
      const candidate = { ...wire, policy: { ...wire.policy, edit } };
      const decoded = decodeSnapshot(candidate);
      expect(decoded.policy.edit).toBe(edit);
      expect(encodeSnapshot(decoded).policy.edit).toBe(edit);
    }

    for (const edit of ["editable", "off_only"] as const) {
      const decoded = decodeSnapshot({ ...wire, policy: { ...wire.policy, edit } });
      expect(decoded.policy.edit).toBe("read_only");
      expect(encodeSnapshot(decoded).policy.edit).toBe("read_only");
      expect(() =>
        encodeSnapshot({
          ...decoded,
          policy: { ...decoded.policy, edit: edit as unknown as typeof decoded.policy.edit },
        }),
      ).toThrow();
    }

    expect(() => decodeSnapshot({ ...wire, policy: { ...wire.policy, edit: "admin" } })).toThrow();
  });

  it("keeps callGate and hiddenReason to the approved v5/v9 codes and rejects route_unsupported", () => {
    const validCallGates = [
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
    ] as const;
    const validHiddenReasons = [
      ...validCallGates,
      "not_attached",
      "regular_client_search",
    ] as const;

    for (const callGate of validCallGates) {
      const decoded = decodeSnapshot({
        ...wire,
        groups: [{ ...wire.groups[0], tools: [{ ...browserStatus, callGate }] }],
      });
      expect(decoded.groups[0]?.tools[0]?.callGate).toBe(callGate);
    }
    for (const hiddenReason of validHiddenReasons) {
      const decoded = decodeSnapshot({
        ...wire,
        groups: [{ ...wire.groups[0], tools: [{ ...browserStatus, hiddenReason }] }],
      });
      expect(decoded.groups[0]?.tools[0]?.hiddenReason).toBe(hiddenReason);
    }
    expect(() =>
      decodeSnapshot({
        ...wire,
        groups: [
          { ...wire.groups[0], tools: [{ ...browserStatus, callGate: "route_unsupported" }] },
        ],
      }),
    ).toThrow();
    expect(() =>
      decodeSnapshot({
        ...wire,
        groups: [
          { ...wire.groups[0], tools: [{ ...browserStatus, hiddenReason: "route_unsupported" }] },
        ],
      }),
    ).toThrow();
  });

  it("preserves the difference between an empty observation and missing evidence", () => {
    const provider = {
      ...ownerProvider,
      native: { coverage: "unknown", knownNames: [] },
      mcp: { coverage: "observed", servers: [], observedAt: wire.sampledAt },
      extensions: { coverage: "unknown", plugins: [] },
    };
    const snapshot = { ...wire, provider };
    expect(encodeSnapshot(decodeSnapshot(snapshot))).toEqual(snapshot);
    expect(() =>
      decodeSnapshot({ ...wire, catalog: { ...wire.catalog, model: "confirmed" } }),
    ).toThrow();
  });

  it("skips future group and tool IDs and counts omitted descriptors locally", () => {
    const codec = Schema.toCodecJson(
      Schema.Exit(ThreadToolsSnapshot, ThreadToolsReadError, Schema.Never),
    );
    const decode = Schema.decodeUnknownSync(codec);
    const encode = Schema.encodeSync(codec);
    const future = {
      ...wire,
      groups: [
        { id: "futureGroup", futureOnly: "arbitrary shape" },
        {
          ...wire.groups[0],
          tools: [{ name: "future_tool", futureOnly: true }, browserStatus],
        },
      ],
    };
    const result = decode({ _tag: "Success", value: future });
    expect(result).toEqual(Exit.succeed({ ...wire, unknownDescriptorCount: 2 }));
    expect(encode(result)).toEqual({ _tag: "Success", value: wire });
    expect(() =>
      decodeSnapshot({
        ...wire,
        groups: [{ ...wire.groups[0], tools: [{ ...browserStatus, access: "broken" }] }],
      }),
    ).toThrow();
  });

  it("keeps a retryable read error closed to public reasons", () => {
    const decode = Schema.decodeUnknownSync(ThreadToolsReadError);
    const encode = Schema.encodeSync(ThreadToolsReadError);
    const error = { _tag: "ThreadToolsReadError", threadId: wire.threadId, reason: "timeout" };
    expect(encode(decode({ ...error, cause: "internal diagnostic" }))).toEqual(error);
    expect(() => decode({ ...error, reason: "raw provider failure" })).toThrow();
  });

  it("keeps the read capability optional for an older server and invisible to an older client", () => {
    const NewCapabilities = Schema.Struct({
      ...ExecutionEnvironmentCapabilities.fields,
      ...ThreadToolsReadCapabilities.fields,
    });
    const decodeBefore = Schema.decodeUnknownSync(ExecutionEnvironmentCapabilities);
    const decodeAfter = Schema.decodeUnknownSync(NewCapabilities);
    const encodeAfter = Schema.encodeSync(NewCapabilities);
    const old = { repositoryIdentity: false, threadForceStop: true };
    const current = { ...old, threadToolsReadVersion: 1 };

    expect(decodeBefore(current)).toEqual(old);
    expect(decodeAfter(old)).toEqual(old);
    expect(decodeAfter(current)).toEqual(current);
    expect(
      decodeAfter({ ...current, threadToolsReadVersion: 2 }).threadToolsReadVersion,
    ).toBeUndefined();
    expect(encodeAfter(decodeAfter(old))).toEqual(old);
  });

  it("keeps the optional summary compatible with the existing shell decoder", () => {
    const ShellWithTools = Schema.Struct({
      ...OrchestrationV2ThreadShellJson.fields,
      toolkitPolicySummary: ForwardCompatibleOptional(ToolkitPolicySummary),
    });
    const encodeBefore = Schema.encodeSync(OrchestrationV2ThreadShellJson);
    const decodeBefore = Schema.decodeUnknownSync(OrchestrationV2ThreadShellJson);
    const decodeAfter = Schema.decodeUnknownSync(ShellWithTools);
    const encodeAfter = Schema.encodeSync(ShellWithTools);
    const old = encodeBefore(decodeBefore(encodeBefore(v2ThreadShell)));
    const current = { ...old, toolkitPolicySummary: summary };

    expect(decodeBefore(current)).toEqual(decodeBefore(old));
    expect(decodeAfter(old)).not.toHaveProperty("toolkitPolicySummary");
    expect(encodeAfter(decodeAfter(old))).toEqual(old);
    expect(encodeAfter(decodeAfter(current))).toEqual(current);
    expect(
      decodeAfter({
        ...old,
        toolkitPolicySummary: { ...summary, off: ["linkedEnvironments", "futureGroup"] },
      }).toolkitPolicySummary,
    ).toEqual({ ...summary, unknownOffCount: 1 });
  });

  it("keeps the optional summary compatible with the existing linked thread decoder", () => {
    const LinkedThreadWithTools = Schema.Struct({
      ...OrchestrationV2AppThreadJson.fields,
      toolkitPolicySummary: ForwardCompatibleOptional(ToolkitPolicySummary),
    });
    const encodeBefore = Schema.encodeSync(OrchestrationV2AppThreadJson);
    const decodeBefore = Schema.decodeUnknownSync(OrchestrationV2AppThreadJson);
    const decodeAfter = Schema.decodeUnknownSync(LinkedThreadWithTools);
    const olderPeer = encodeBefore(v2Projection.thread);
    const current = { ...olderPeer, toolkitPolicySummary: summary };

    expect(decodeBefore(current)).toEqual(decodeBefore(olderPeer));
    expect(decodeBefore(current)).not.toHaveProperty("toolkitPolicySummary");
    expect(decodeAfter(olderPeer)).not.toHaveProperty("toolkitPolicySummary");
    expect(decodeAfter(current).toolkitPolicySummary).toEqual(summary);
  });

  it.each([
    "plugin:connector",
    "plugin@marketplace",
    "@scope/name",
    "@scope/name:connector",
    "My MCP",
    "n".repeat(64),
  ])("preserves approved identifier %s exactly", (name) =>
    expect(decodeProviderName(name)).toBe(name),
  );

  it.each([
    "https://example.invalid",
    "mailto:test@example.invalid",
    "/tmp/tool",
    "C:/work/tool",
    "\\\\host\\tool",
    "a/./b",
    "a..b",
    "a//b",
    "a  b",
    "@scope",
    " a",
    "a\n",
    "é",
    "n".repeat(65),
  ])("rejects unsuitable provider identifier %j", (name) =>
    expect(decodeProviderNameOption(name)._tag).toBe("None"),
  );

  it("fits the baseline T3 roster with all optional tool evidence populated", () => {
    const tools = ThreadToolsToolName.literals.map((name) => ({
      ...browserStatus,
      name,
      access: "mixed",
      effect: "depends_on_action",
      protocolListing: "deferred",
      callGate: "missing_background_wait",
      hiddenReason: "regular_client_search",
      requires: ["live_caller", "runtime_mode", "link_origin", "action_input"],
    }));
    const groups = ThreadToolsGroupId.literals.map((id, index) => ({
      id,
      control: id === "core" ? "core" : id === "devices" ? "device_upgrade" : "switch",
      choice: "unknown",
      tools: tools.filter(
        (_, toolIndex) => toolIndex % ThreadToolsGroupId.literals.length === index,
      ),
    }));
    const encoded = encodeSnapshot(decodeSnapshot({ ...wire, groups }));
    expect(encoded.groups.flatMap((group) => group.tools)).toHaveLength(tools.length);
    expect(jsonBytes(encoded)).toBeLessThanOrEqual(32 * 1024);
  });

  it("rejects more than 128 tools across groups and more than 16 groups", () => {
    const group = (id: "browser" | "visuals", prefix: string, count: number) => ({
      ...wire.groups[0],
      id,
      tools: Array.from({ length: count }, (_, index) => ({ name: `${prefix}_${index}` })),
    });
    const decoded128 = decodeSnapshot({
      ...wire,
      groups: [group("browser", "future_a", 64), group("visuals", "future_b", 64)],
    });
    expect(decoded128.groups).toHaveLength(2);
    expect(decoded128.unknownDescriptorCount).toBe(128);
    expect(() =>
      decodeSnapshot({
        ...wire,
        groups: [group("browser", "future_a", 64), group("visuals", "future_b", 65)],
      }),
    ).toThrow();
    const sixteenGroups = [
      ...ThreadToolsGroupId.literals.map((id) => ({ ...wire.groups[0], id, tools: [] })),
      { id: "futureGroup1", tools: [] },
      { id: "futureGroup2", tools: [] },
    ];
    expect(decodeSnapshot({ ...wire, groups: sixteenGroups }).groups).toHaveLength(
      ThreadToolsGroupId.literals.length,
    );
    expect(() =>
      decodeSnapshot({
        ...wire,
        groups: [...sixteenGroups, { id: "futureGroup3", tools: [] }],
      }),
    ).toThrow();
  });

  it("rejects duplicate group IDs, tool names, and provider row ordinals", () => {
    const baseDecoded = decodeSnapshot({ ...wire, provider: ownerProvider });
    const emptyBrowser = { ...wire.groups[0], tools: [] };
    const duplicateGroups = [emptyBrowser, emptyBrowser];
    const duplicateToolsSameGroup = [{ ...wire.groups[0], tools: [browserStatus, browserStatus] }];
    const duplicateToolsAcrossGroups = [
      wire.groups[0],
      { ...wire.groups[0], id: "visuals" as const, tools: [browserStatus] },
    ];
    const duplicateMcpOrdinals = {
      ...ownerProvider,
      mcp: {
        ...ownerProvider.mcp,
        servers: [
          { ordinal: 1, state: "ready" as const },
          { ordinal: 1, state: "failed" as const },
        ],
      },
    };
    const duplicatePluginOrdinals = {
      ...ownerProvider,
      extensions: {
        ...ownerProvider.extensions,
        plugins: [
          { ordinal: 1, state: "enabled" as const },
          { ordinal: 1, state: "disabled" as const },
        ],
      },
    };

    expect(() => decodeSnapshot({ ...wire, groups: duplicateGroups })).toThrow();
    expect(() => decodeSnapshot({ ...wire, groups: duplicateToolsSameGroup })).toThrow();
    expect(() => decodeSnapshot({ ...wire, groups: duplicateToolsAcrossGroups })).toThrow();
    expect(() => decodeSnapshot({ ...wire, provider: duplicateMcpOrdinals })).toThrow();
    expect(() => decodeSnapshot({ ...wire, provider: duplicatePluginOrdinals })).toThrow();

    expect(() => encodeSnapshot({ ...baseDecoded, groups: duplicateGroups })).toThrow();
    expect(() => encodeSnapshot({ ...baseDecoded, groups: duplicateToolsAcrossGroups })).toThrow();
    expect(() => encodeSnapshot({ ...baseDecoded, provider: duplicateMcpOrdinals })).toThrow();
    expect(() => encodeSnapshot({ ...baseDecoded, provider: duplicatePluginOrdinals })).toThrow();
  });

  it("enforces the encoded byte limit using UTF-8 inside the RPC codec", () => {
    const codec = Schema.toCodecJson(
      Schema.Exit(ThreadToolsSnapshot, ThreadToolsReadError, Schema.Never),
    );
    const decode = Schema.decodeUnknownSync(codec);
    const encode = Schema.encodeSync(codec);
    const threadId = "界".repeat(11_000);
    const oversized = { ...wire, threadId };

    expect(JSON.stringify(oversized).length).toBeLessThan(32 * 1024);
    expect(jsonBytes(oversized)).toBeGreaterThan(32 * 1024);
    expect(() => decode({ _tag: "Success", value: oversized })).toThrow();
    expect(() =>
      encode(Exit.succeed({ ...decodeSnapshot(wire), threadId: ThreadId.make(threadId) })),
    ).toThrow();
  });

  it.each([
    ["negative revision", { policy: { ...wire.policy, revision: -1 } }],
    ["oversized Off count", { policy: { ...wire.policy, unknownOffCount: 33 } }],
    ["unsafe integer incarnation", { attachmentGeneration: Number.MAX_SAFE_INTEGER + 1 }],
    [
      "private native identifier",
      {
        provider: {
          ...ownerProvider,
          native: { ...ownerProvider.native, knownNames: ["native_internal"] },
        },
      },
    ],
    ["unrecognized delivery", { provider: { ...ownerProvider, delivery: "guess" } }],
    [
      "oversized collection",
      {
        provider: {
          ...ownerProvider,
          mcp: {
            ...ownerProvider.mcp,
            servers: Array.from({ length: 33 }, () => ownerProvider.mcp.servers[0]),
          },
        },
      },
    ],
    [
      "invalid ordinal",
      {
        provider: {
          ...ownerProvider,
          extensions: { ...ownerProvider.extensions, plugins: [{ ordinal: 0, state: "unknown" }] },
        },
      },
    ],
  ])("rejects %s", (_description, patch) => {
    expect(() => decodeSnapshot({ ...wire, ...patch })).toThrow();
  });
});

describe("shared Tools fixtures", () => {
  it.each(
    Object.entries(threadToolsReadFixtures).flatMap(([name, { state }]) =>
      "snapshot" in state ? [[name, state.snapshot] as const] : [],
    ),
  )("round-trips the %s sample", (_name, snapshot) => {
    expect(decodeSnapshot(encodeSnapshot(snapshot))).toEqual(snapshot);
  });

  it("decodes the future descriptor fixture to the known inventory and omission count", () => {
    expect(decodeSnapshot(threadToolsFutureDescriptorFixture.wire)).toEqual(
      threadToolsFutureDescriptorFixture.expected,
    );
  });

  it("preserves the same attachment across revisions and retires old list evidence", () => {
    const { previous, current } = threadToolsRevisionFixture;
    expect(current.key.attachmentGeneration).toBe(previous.key.attachmentGeneration);
    expect(decodeSnapshot(encodeSnapshot(previous.snapshot)).policy.revision).toBe(0);
    const newer = decodeSnapshot(encodeSnapshot(current.snapshot));
    expect(newer.policy.revision).toBe(2);
    expect(newer.catalog).toEqual({ mode: "unknown", model: "unconfirmed", provenance: "unknown" });
    expect(
      newer.groups.flatMap((group) => group.tools.map((tool) => tool.serverListEvidence)),
    ).toEqual(["unknown", "unknown"]);
  });
});
