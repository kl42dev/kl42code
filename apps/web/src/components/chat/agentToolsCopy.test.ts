import {
  threadToolsFutureDescriptorFixture,
  threadToolsReadFixtures,
} from "@t3tools/client-runtime/state/thread-tools-fixtures";
import { ThreadToolsSnapshot } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { m } from "../../i18n/messages";
import {
  describeThreadToolsCopy,
  describeThreadToolsError,
  presentLinkedThreadTools,
  presentThreadToolsSnapshot,
} from "./agentToolsCopy";

const decodeSnapshot = Schema.decodeSync(ThreadToolsSnapshot);
const ownerWarmSnapshot = threadToolsReadFixtures.ownerWarm.state.snapshot;
const restrictedSnapshot = threadToolsReadFixtures.scopedDirect.state.snapshot;
const stoppedSnapshot = threadToolsReadFixtures.stopped.state.snapshot;

describe("agentToolsCopy", () => {
  it("presents direct snapshots, role-restricted provider omission, capability diffs, empty-vs-unknown provider collections, and linked views", () => {
    expect(describeThreadToolsCopy("no_attachment", m)).toBe("No active T3 tool connection");
    expect(describeThreadToolsCopy("attachment_unknown", m)).toBe("Connection unknown");
    expect(describeThreadToolsCopy("catalog_unconfirmed", m)).toBe(
      "The setting applies to new calls. The agent may still show an older list.",
    );
    expect(describeThreadToolsError("timeout", m)).toContain("timed out");
    expect(describeThreadToolsError("permission_check_failed", m)).toBe(
      "Could not verify session permissions. Retry to check again.",
    );

    const warm = presentThreadToolsSnapshot(ownerWarmSnapshot, "en-US", m);
    expect(warm.attachment.label).toBe("Connected");
    // backgroundWait issued is "unknown" while nextAttachment is "withheld" -> MUST NOT diff unknown against known.
    expect(warm.attachment.nextAttachmentDiffs).toEqual([]);
    expect(warm.forge.label).toBe("Available");
    expect(warm.forge.observedAtLabel).toEqual(expect.any(String));
    expect(warm.deviceReadiness.label).toBe("Ready");
    expect(warm.deviceReadiness.notice).toBeNull();
    expect(warm.catalog.modeLabel).toBe("Deferred (tool search)");
    expect(warm.catalog.caution).toBe(
      "The setting applies to new calls. The agent may still show an older list.",
    );
    expect(warm.groups.map((group) => group.label)).toEqual([
      "Browser preview",
      "Simulators & emulators",
    ]);
    expect(warm.groups[0]?.tools[0]).toMatchObject({
      name: "preview_status",
      protocolListingLabel: "Listed",
      serverListEvidenceLabel: "In server list",
      callGateLabel: "Conditional at call time",
      hiddenReasonLabel: null,
    });
    expect(warm.provider).not.toBeNull();
    expect(warm.provider?.driverLabel).toBe("Claude");
    expect(warm.provider?.deliveryLabel).toBe("Claude HTTP with tool search");
    expect(warm.provider?.native.countNote).toBe(
      "12 entries in provider init list (may include MCP tools)",
    );
    expect(warm.provider?.native.observedAtLabel).toEqual(expect.any(String));
    expect(warm.provider?.native.knownNamesLabel).toBe("Reported familiar names");
    expect(warm.provider?.native.knownNames).toEqual(["read", "glob"]);
    expect(warm.provider?.mcp.observedAtLabel).toEqual(expect.any(String));
    expect(warm.provider?.mcp.servers.map((server) => server.displayName)).toEqual([
      "@scope/name:connector",
      "Server 2",
    ]);
    expect(warm.provider?.mcp.servers[0]?.toolCountLabel).toContain("3");
    expect(warm.provider?.extensions.observedAtLabel).toBeNull();
    expect(warm.provider?.extensions.plugins[0]?.displayName).toBe("plugin@marketplace");

    // Extensions observedAt and singular/observed native counts format distinctly.
    const withExtensionObservedAt = presentThreadToolsSnapshot(
      {
        ...ownerWarmSnapshot,
        provider: {
          ...ownerWarmSnapshot.provider,
          native: {
            ...ownerWarmSnapshot.provider.native,
            count: 1,
          },
          extensions: {
            ...ownerWarmSnapshot.provider.extensions,
            observedAt: ownerWarmSnapshot.sampledAt,
          },
        },
      },
      "en-US",
      m,
    );
    expect(withExtensionObservedAt.provider?.native.countNote).toBe(
      "1 entry in provider init list (may include MCP tools)",
    );
    expect(withExtensionObservedAt.provider?.extensions.observedAtLabel).toEqual(
      expect.any(String),
    );

    // Known-vs-known capability difference IS reported.
    const diffed = presentThreadToolsSnapshot(
      {
        ...ownerWarmSnapshot,
        attachment: {
          ...ownerWarmSnapshot.attachment,
          nextAttachment: { ...ownerWarmSnapshot.attachment.nextAttachment, browser: "withheld" },
        },
      },
      "en-US",
      m,
    );
    expect(diffed.attachment.nextAttachmentDiffs).toEqual([
      {
        key: "browser",
        label: "Browser",
        issuedLabel: "Granted",
        nextAttachmentLabel: "Withheld",
      },
    ]);

    // Restricted roles omit the provider block completely.
    const narrow = presentThreadToolsSnapshot(restrictedSnapshot, "en-US", m);
    expect(narrow.provider).toBeNull();

    // Stopped thread distinguishes no attachment + unknown provider details.
    const stopped = presentThreadToolsSnapshot(stoppedSnapshot, "en-US", m);
    expect(stopped.forge.observedAtLabel).toBeNull();
    expect(stopped.attachment.label).toBe("No active T3 tool connection");
    expect(stopped.groups[0]?.tools[0]?.hiddenReasonLabel).toBe("No active T3 tool connection");
    expect(stopped.provider?.native.observedAtLabel).toBeNull();
    expect(stopped.provider?.mcp.observedAtLabel).toBeNull();
    expect(stopped.provider?.extensions.observedAtLabel).toBeNull();
    expect(stopped.provider?.native.emptyNotice).toBe("Provider details unavailable");
    expect(stopped.provider?.mcp.emptyNotice).toBe("Provider details unavailable");
    expect(stopped.provider?.extensions.emptyNotice).toBe("Provider details unavailable");

    // Observed empty provider collections are distinct from unknown.
    const observedEmpty = presentThreadToolsSnapshot(
      {
        ...ownerWarmSnapshot,
        provider: {
          ...ownerWarmSnapshot.provider,
          native: { coverage: "observed", knownNames: [] },
          mcp: { coverage: "observed", servers: [] },
          extensions: { coverage: "observed", plugins: [] },
        },
      },
      "en-US",
      m,
    );
    expect(observedEmpty.provider?.native.emptyNotice).toBe("No native tools observed.");
    expect(observedEmpty.provider?.mcp.emptyNotice).toBe("No provider MCP servers observed.");
    expect(observedEmpty.provider?.extensions.emptyNotice).toBe("No extensions observed.");

    // Device unavailable notice is independent of issued device capability.
    const devUnavailable = presentThreadToolsSnapshot(
      threadToolsReadFixtures.deviceUnavailable.state.snapshot,
      "en-US",
      m,
    );
    expect(devUnavailable.deviceReadiness.notice).toBe("Device host is unavailable.");
    expect(devUnavailable.attachment.issued.find((item) => item.key === "devices")?.state).toBe(
      "granted",
    );

    // Policy error and unknown descriptor count surface explicit notices.
    const policyErr = presentThreadToolsSnapshot(
      threadToolsReadFixtures.policyError.state.snapshot,
      "en-US",
      m,
    );
    expect(policyErr.policy.editNotice).toBe(
      "Tool settings could not be verified. Registered groups and connection details are still shown.",
    );
    expect(policyErr.groups[0]?.choiceLabel).toBe("Unknown");

    // Read-only policy edit enums use inspection-only wording and never promise editing.
    const peerOrigin = presentThreadToolsSnapshot(
      { ...ownerWarmSnapshot, policy: { ...ownerWarmSnapshot.policy, edit: "peer_origin" } },
      "en-US",
      m,
    );
    expect(peerOrigin.policy.editNotice).toBe(
      "Inspect full tool details on the owning environment.",
    );
    expect(peerOrigin.policy.editNotice).not.toMatch(/chang|edit/i);

    const unsupportedEdit = presentThreadToolsSnapshot(
      { ...ownerWarmSnapshot, policy: { ...ownerWarmSnapshot.policy, edit: "unsupported" } },
      "en-US",
      m,
    );
    expect(unsupportedEdit.policy.editNotice).toBe(
      "Tool inspection is read-only on this environment.",
    );
    expect(unsupportedEdit.policy.editNotice).not.toMatch(/chang|edit/i);

    const future = presentThreadToolsSnapshot(
      threadToolsFutureDescriptorFixture.expected,
      "en-US",
      m,
    );
    expect(future.unknownDescriptorCount).toBe(2);
    expect(future.unknownDescriptorNotice).toContain("2");

    // Linked present vs older-peer absent summary.
    const linked = presentLinkedThreadTools(
      threadToolsReadFixtures.linked.state.summary,
      "Build Box",
      m,
    );
    expect(linked.hasSummary).toBe(true);
    expect(linked.destinationNote).toBe(
      "Open this thread on Build Box to inspect full tool details.",
    );
    expect(linked.summary?.offGroups).toEqual([{ id: "browser", label: "Browser preview" }]);
    expect(linked.summary?.unknownOffNotice).toContain("1");
    expect(linked.summary?.restrictedWorkLabel).toBe("Active");

    const olderPeer = presentLinkedThreadTools(undefined, "Build Box", m);
    expect(olderPeer.hasSummary).toBe(false);
    expect(olderPeer.summary).toBeNull();
    expect(olderPeer.notice).toBe("Tool settings are unknown from this linked preview.");

    // Timestamps accepted by the codec beyond ECMA Date bounds omit formatted time instead of throwing.
    const OUT_OF_RANGE_EPOCH = 8_640_000_000_000_001;
    const outOfRangeSnapshot = decodeSnapshot({
      ...ownerWarmSnapshot,
      sampledAt: OUT_OF_RANGE_EPOCH,
      forge: { ...ownerWarmSnapshot.forge, observedAt: OUT_OF_RANGE_EPOCH },
      catalog: { ...ownerWarmSnapshot.catalog, listReturnedAt: OUT_OF_RANGE_EPOCH },
      provider: {
        ...ownerWarmSnapshot.provider,
        native: { ...ownerWarmSnapshot.provider.native, observedAt: OUT_OF_RANGE_EPOCH },
        mcp: { ...ownerWarmSnapshot.provider.mcp, observedAt: OUT_OF_RANGE_EPOCH },
        extensions: { ...ownerWarmSnapshot.provider.extensions, observedAt: OUT_OF_RANGE_EPOCH },
      },
    });
    const presentedOutOfRange = presentThreadToolsSnapshot(outOfRangeSnapshot, "en-US", m);
    expect(presentedOutOfRange.sampledAtLabel).toBeNull();
    expect(presentedOutOfRange.forge.observedAtLabel).toBeNull();
    expect(presentedOutOfRange.catalog.listReturnedAtLabel).toBeNull();
    expect(presentedOutOfRange.provider?.native.observedAtLabel).toBeNull();
    expect(presentedOutOfRange.provider?.mcp.observedAtLabel).toBeNull();
    expect(presentedOutOfRange.provider?.extensions.observedAtLabel).toBeNull();
    expect(presentedOutOfRange.groups.map((group) => group.id)).toEqual(["browser", "devices"]);
  });
});
