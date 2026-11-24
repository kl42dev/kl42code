import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  ThreadId,
  ThreadToolsSnapshot,
  type ThreadToolsGroupId,
} from "@t3tools/contracts";
import {
  threadToolsFutureDescriptorFixture,
  threadToolsReadFixtures,
  threadToolsRevisionFixture,
  type ThreadToolsCopyKey,
} from "@t3tools/client-runtime/state/thread-tools-fixtures";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { m } from "../../i18n/messages";
import {
  describeToolsReadAnnouncement,
  isAgentInspectorReadActive,
  presentDirectToolsSnapshot,
  presentLinkedToolsSummary,
  presentThreadToolsState,
  readOptionalToolkitPolicySummary,
  resolveDirectFixtureState,
  resolveDirectToolsReadiness,
  resolveThreadToolsCapability,
  resolveThreadToolsGrant,
  resolveThreadToolsTarget,
  selectDirectToolkitPolicySummary,
  selectLinkedThreadToolsState,
  shouldStackToolsRow,
  THREAD_TOOLS_COPY,
  type NativeChildAttributionThread,
} from "./agentTools.logic";

const decodeSnapshot = Schema.decodeUnknownSync(ThreadToolsSnapshot);

describe("agentTools.logic", () => {
  it("maps every Package A copy key to a non-empty localized message", () => {
    const keys: ReadonlyArray<ThreadToolsCopyKey> = [
      "loading",
      "unsupported",
      "forbidden",
      "read_only",
      "linked_summary",
      "linked_unknown",
      "no_attachment",
      "attachment_unknown",
      "policy_unavailable",
      "provider_unknown",
      "provider_empty",
      "device_unavailable",
      "catalog_unconfirmed",
      "read_error",
      "stale",
    ];
    for (const key of keys) {
      expect(m(THREAD_TOOLS_COPY[key]).trim().length).toBeGreaterThan(0);
    }
  });

  it("gates direct reads independently on expansion, capability v1, and orchestration:read scope", () => {
    expect(resolveDirectFixtureState(threadToolsReadFixtures.ownerWarm, false)).toEqual({
      status: "collapsed",
    });

    expect(resolveDirectFixtureState(threadToolsReadFixtures.unsupported, true)).toEqual({
      status: "unsupported",
    });

    expect(resolveDirectFixtureState(threadToolsReadFixtures.withoutReadScope, true)).toEqual({
      status: "forbidden",
    });

    expect(resolveDirectFixtureState(threadToolsReadFixtures.ownerWarm, true)).toEqual(
      threadToolsReadFixtures.ownerWarm.state,
    );

    // Capability resolution distinguishes missing/loading config from loaded legacy config.
    expect(resolveThreadToolsCapability(null)).toBe("unknown");
    expect(resolveThreadToolsCapability(undefined)).toBe("unknown");
    expect(resolveThreadToolsCapability({ environment: { capabilities: {} } })).toBe("unsupported");
    expect(
      resolveThreadToolsCapability({
        environment: { capabilities: { threadToolsReadVersion: 2 } },
      }),
    ).toBe("unsupported");
    expect(
      resolveThreadToolsCapability({
        environment: { capabilities: { threadToolsReadVersion: 1 } },
      }),
    ).toBe("supported");

    // Grant resolution distinguishes pending session from confirmed denial.
    expect(resolveThreadToolsGrant({ hasReadScope: false, readScopeDenied: false })).toBe(
      "unknown",
    );
    expect(resolveThreadToolsGrant({ hasReadScope: false, readScopeDenied: true })).toBe(
      "forbidden",
    );
    expect(resolveThreadToolsGrant({ hasReadScope: true, readScopeDenied: false })).toBe("granted");

    // Pending config or pending auth session reports loading rather than Update required / No access.
    expect(
      resolveDirectToolsReadiness({
        expanded: true,
        capability: "unknown",
        grant: "unknown",
      }),
    ).toEqual({ status: "loading" });
    expect(
      resolveDirectToolsReadiness({
        expanded: true,
        capability: "supported",
        grant: "unknown",
      }),
    ).toEqual({ status: "loading" });
    expect(
      resolveDirectToolsReadiness({
        expanded: true,
        capability: "unsupported",
        grant: "unknown",
      }),
    ).toEqual({ status: "unsupported" });
  });

  it("drops owner-only payloads immediately on grant downgrade or collapse", () => {
    expect(
      resolveDirectToolsReadiness({
        expanded: true,
        capability: "supported",
        grant: "forbidden",
      }),
    ).toEqual({ status: "forbidden" });

    expect(
      resolveDirectToolsReadiness({
        expanded: true,
        capability: "unsupported",
        grant: "granted",
      }),
    ).toEqual({ status: "unsupported" });

    expect(
      resolveDirectToolsReadiness({
        expanded: false,
        capability: "supported",
        grant: "granted",
      }),
    ).toEqual({ status: "collapsed" });

    // Without orchestration:read on a direct fixture, owner data is never returned.
    expect(
      resolveDirectFixtureState(
        {
          ...threadToolsReadFixtures.ownerWarm,
          permissions: [AuthDiagnosticsReadScope],
        },
        true,
      ),
    ).toEqual({ status: "forbidden" });

    // With orchestration:read restored and capability v1, the state passes through.
    expect(
      resolveDirectFixtureState(
        {
          ...threadToolsReadFixtures.scopedDirect,
          permissions: [AuthOrchestrationReadScope],
        },
        true,
      ),
    ).toEqual(threadToolsReadFixtures.scopedDirect.state);

    // Linked selector matches C's contract cleanly.
    expect(selectLinkedThreadToolsState({ expanded: false })).toEqual({ status: "collapsed" });
    expect(selectLinkedThreadToolsState({ expanded: true })).toEqual({ status: "linked" });
    expect(
      selectLinkedThreadToolsState({
        expanded: true,
        summary: threadToolsReadFixtures.linked.state.summary,
      }),
    ).toEqual(threadToolsReadFixtures.linked.state);
  });

  it("presents owner warm snapshot with names, ordinal fallback, issued vs next comparison, and catalog caution", () => {
    const view = presentDirectToolsSnapshot(
      threadToolsReadFixtures.ownerWarm.state.snapshot,
      "en",
      m,
    );

    expect(view.attachmentLabel).toBe("Active T3 tool connection");
    expect(view.catalogCaution).toBe(
      "The setting applies to new calls. The agent may still show an older list.",
    );
    expect(view.policyReadOnlyNote).toBe("Read-only");
    // backgroundWait is unknown on issued and withheld on nextAttachment, so it must not claim a diff.
    const bgCap = view.capabilities.find((cap) => cap.id === "backgroundWait");
    expect(bgCap?.differs).toBe(false);

    expect(view.provider).not.toBeNull();
    expect(view.provider?.driverLabel).toBe("Claude Code");
    expect(view.provider?.native.coverageNote).toContain("Partial · ");
    expect(view.provider?.native.countLabel).toBe(
      "12 entries in provider initialization list (may include MCP)",
    );
    expect(view.provider?.native.knownNames).toEqual(["read", "glob"]);
    expect(view.provider?.mcp.coverageNote).toContain("Partial · ");
    expect(view.provider?.mcp.rows).toEqual([
      expect.objectContaining({
        id: "mcp:1",
        label: "@scope/name:connector",
        stateLabel: "Ready",
        sourceLabel: "Project",
      }),
      expect.objectContaining({
        id: "mcp:2",
        label: "Server 2",
        stateLabel: "Unknown",
      }),
    ]);
    expect(view.provider?.extensions.rows).toEqual([
      expect.objectContaining({
        id: "ext:1",
        label: "plugin@marketplace",
        stateLabel: "Enabled",
      }),
    ]);
    expect(view.groups.map((group) => group.id)).toEqual(["browser", "devices"]);
    expect(view.groups[0]?.label).toBe("Browser preview");
    expect(view.groups[1]?.label).toBe("Simulators & emulators");
  });

  it.each(["scopedDirect", "teamViewer", "teamOperator"] as const)(
    "omits the provider block completely for narrow direct role %s",
    (fixtureName) => {
      const view = presentDirectToolsSnapshot(
        threadToolsReadFixtures[fixtureName].state.snapshot,
        "en",
        m,
      );
      expect(view.provider).toBeNull();
      expect(view.groups.length).toBeGreaterThan(0);
    },
  );

  it("distinguishes confirmed stopped/unattached from unknown connection and observed empty from unknown provider", () => {
    const stoppedView = presentDirectToolsSnapshot(
      threadToolsReadFixtures.stopped.state.snapshot,
      "en",
      m,
    );
    expect(stoppedView.attachmentLabel).toBe("No active T3 tool connection");
    expect(stoppedView.provider?.native.emptyLabel).toBe("Provider details unavailable");
    expect(stoppedView.provider?.mcp.emptyLabel).toBe("Provider details unavailable");
    expect(stoppedView.provider?.extensions.emptyLabel).toBe("Provider details unavailable");

    const unknownConnView = presentDirectToolsSnapshot(
      {
        ...threadToolsReadFixtures.stopped.state.snapshot,
        attachment: {
          ...threadToolsReadFixtures.stopped.state.snapshot.attachment,
          state: "unknown",
        },
        provider: {
          visibility: "owner",
          driver: "claudeAgent",
          delivery: "claude_search",
          native: { coverage: "observed", count: 0, knownNames: [] },
          mcp: { coverage: "observed", servers: [] },
          extensions: { coverage: "observed", plugins: [] },
        },
      },
      "en",
      m,
    );
    expect(unknownConnView.attachmentLabel).toBe("Connection unknown");
    expect(unknownConnView.provider?.native.emptyLabel).toBe("None reported.");
    expect(unknownConnView.provider?.mcp.emptyLabel).toBe("None reported.");
    expect(unknownConnView.provider?.extensions.emptyLabel).toBe("None reported.");
  });

  it("shows Device host unavailable independently of granted Devices capability", () => {
    const view = presentDirectToolsSnapshot(
      threadToolsReadFixtures.deviceUnavailable.state.snapshot,
      "en",
      m,
    );
    const devicesCap = view.capabilities.find((cap) => cap.id === "devices");
    expect(devicesCap?.issuedLabel).toBe("Granted");
    expect(view.deviceReadinessLabel).toBe("Device host unavailable");
  });

  it("surfaces unavailable policy error while keeping T3 groups and provider usable", () => {
    const view = presentDirectToolsSnapshot(
      threadToolsReadFixtures.policyError.state.snapshot,
      "en",
      m,
    );
    expect(view.policyReadOnlyNote).toBe("Toolkit policy is unavailable.");
    expect(view.groups.every((group) => group.choiceLabel === "Unknown")).toBe(true);
    expect(view.provider).not.toBeNull();
  });

  it("counts omitted unknown future descriptors and unrecognized Off IDs", () => {
    const decodedFuture = decodeSnapshot(threadToolsFutureDescriptorFixture.wire);
    const futureView = presentDirectToolsSnapshot(decodedFuture, "en", m);
    expect(futureView.unknownDescriptorNote).toContain("2");

    const revisionTwoView = presentDirectToolsSnapshot(
      threadToolsRevisionFixture.current.snapshot,
      "en",
      m,
    );
    expect(revisionTwoView.offSummaryLabel).toContain("Browser preview");
    expect(revisionTwoView.offSummaryLabel).toContain("1 unrecognized");
    expect(revisionTwoView.restrictedWorkLabel).toBe("Restricted work active");
  });

  it("presents linked SSE summary accurately and never fabricates a Default badge when absent", () => {
    const withSummary = presentLinkedToolsSummary(
      threadToolsReadFixtures.linked.state.summary,
      "Mac Studio",
      m,
    );
    expect(withSummary.hasSummary).toBe(true);
    expect(withSummary.destinationNote).toContain("Mac Studio");
    expect(withSummary.offLabels).toContain("Browser preview");
    expect(withSummary.unknownOffNote).toContain("1");
    expect(withSummary.restrictedWorkLabel).toBe("Restricted work active");

    const withoutSummary = presentLinkedToolsSummary(undefined, "Mac Studio", m);
    expect(withoutSummary.hasSummary).toBe(false);
    expect(withoutSummary.statusNote).toBe("Toolkit status is unknown on this linked view.");
    expect(withoutSummary.badgeLabel).toBeNull();
    expect(withoutSummary.statusNote).not.toContain("Default");

    // Collapsed presentation with no summary never invents a Default badge.
    const collapsed = presentThreadToolsState(
      { status: "collapsed" },
      { locale: "en", resolve: m },
    );
    expect(collapsed.badgeLabel).toBeNull();
  });

  it("decodes optional toolkitPolicySummary from a thread payload safely", () => {
    expect(readOptionalToolkitPolicySummary(null)).toBeUndefined();
    expect(readOptionalToolkitPolicySummary({ id: "t1" })).toBeUndefined();
    expect(
      readOptionalToolkitPolicySummary({ toolkitPolicySummary: { bad: true } }),
    ).toBeUndefined();
    expect(
      readOptionalToolkitPolicySummary({
        toolkitPolicySummary: {
          version: 1,
          revision: 2,
          off: ["browser", "futureToolkit"],
          unknownOffCount: 0,
          restrictedWork: "active",
        },
      }),
    ).toEqual({
      version: 1,
      revision: 2,
      off: ["browser"] as ReadonlyArray<ThreadToolsGroupId>,
      unknownOffCount: 1,
      restrictedWork: "active",
    });
  });

  it("keeps native-child note visible and avoids double-mounting reads across sheet and column", () => {
    const nativeChild = presentDirectToolsSnapshot(
      threadToolsReadFixtures.ownerWarm.state.snapshot,
      "en",
      m,
      { isNativeChild: true },
    );
    expect(nativeChild.nativeChildNote).toBe("Follows the owning thread's read-only tool gate.");

    // Folded sheet active only while sheetOpen is true and column is unsupported; stops immediately on close or unfold.
    expect(
      isAgentInspectorReadActive({
        inSheet: true,
        sheetOpen: true,
        columnSupported: false,
        auxiliaryPaneVisible: false,
      }),
    ).toBe(true);
    expect(
      isAgentInspectorReadActive({
        inSheet: true,
        sheetOpen: false,
        columnSupported: false,
        auxiliaryPaneVisible: false,
      }),
    ).toBe(false);
    expect(
      isAgentInspectorReadActive({
        inSheet: true,
        sheetOpen: true,
        columnSupported: true,
        auxiliaryPaneVisible: true,
      }),
    ).toBe(false);
    // Column active only when visible.
    expect(
      isAgentInspectorReadActive({
        inSheet: false,
        sheetOpen: false,
        columnSupported: true,
        auxiliaryPaneVisible: true,
      }),
    ).toBe(true);
    expect(
      isAgentInspectorReadActive({
        inSheet: false,
        sheetOpen: false,
        columnSupported: true,
        auxiliaryPaneVisible: false,
      }),
    ).toBe(false);
  });

  it("stacks rows at split/folded inspector widths or enlarged font scales and announces read results", () => {
    expect(shouldStackToolsRow(0, 1)).toBe(true);
    expect(shouldStackToolsRow(288, 1)).toBe(true);
    expect(shouldStackToolsRow(351, 1)).toBe(true);
    expect(shouldStackToolsRow(352, 1)).toBe(false);
    expect(shouldStackToolsRow(400, 1.3)).toBe(true);

    expect(describeToolsReadAnnouncement(threadToolsReadFixtures.ownerWarm.state, m)).toBe(
      "Tools loaded. 2 toolkits.",
    );
    expect(describeToolsReadAnnouncement(threadToolsReadFixtures.readTimeout.state, m)).toBe(
      "Reading thread tools timed out.",
    );
    expect(describeToolsReadAnnouncement(threadToolsReadFixtures.stale.state, m)).toBe(
      "Showing an earlier sample. Refresh for current tool status.",
    );
    expect(describeToolsReadAnnouncement({ status: "collapsed" }, m)).toBeNull();
  });

  it("handles codec-accepted out-of-range timestamps locally without throwing", () => {
    const outOfRange = 8_640_000_000_000_001;
    const decoded = decodeSnapshot({
      ...threadToolsFutureDescriptorFixture.wire,
      sampledAt: outOfRange,
      forge: { state: "available", observedAt: outOfRange },
      catalog: {
        ...threadToolsFutureDescriptorFixture.wire.catalog,
        listReturnedAt: outOfRange,
      },
    });

    const view = presentDirectToolsSnapshot(decoded, "en", m);
    expect(view.sampledAtLabel).toBe("Sample time unknown");
    expect(view.forgeLabel).toBe("Available");
    expect(view.catalogListTimeLabel).toBeNull();
    expect(view.groups.map((group) => group.id)).toEqual(["browser", "devices"]);
    expect(view.provider?.driverLabel).toBe("Claude Code");
  });

  it("distinguishes mixed initialization counts from observed native counts and surfaces configured observation times", () => {
    const ownerSnapshot = threadToolsReadFixtures.ownerWarm.state.snapshot;
    const configuredTime = 1_700_000_000_000;
    const configuredView = presentDirectToolsSnapshot(
      {
        ...ownerSnapshot,
        provider: {
          ...ownerSnapshot.provider,
          native: {
            coverage: "observed",
            observedAt: configuredTime,
            count: 4,
            knownNames: ["read", "glob", "grep", "bash"],
          },
          mcp: {
            coverage: "configured",
            observedAt: configuredTime,
            servers: ownerSnapshot.provider.mcp.servers,
          },
          extensions: {
            coverage: "configured",
            observedAt: configuredTime,
            plugins: ownerSnapshot.provider.extensions.plugins,
          },
        },
      },
      "en",
      m,
    );

    expect(configuredView.provider?.native.countLabel).toBe("4 native tools observed");
    expect(configuredView.provider?.native.coverageNote).toContain("Observed · ");
    expect(configuredView.provider?.mcp.coverageNote).toContain("Configured · ");
    expect(configuredView.provider?.extensions.coverageNote).toContain("Configured · ");

    // Out-of-range provider observedAt degrades locally to base coverage without throwing.
    const invalidTimeView = presentDirectToolsSnapshot(
      {
        ...ownerSnapshot,
        provider: {
          ...ownerSnapshot.provider,
          native: { ...ownerSnapshot.provider.native, observedAt: 8_640_000_000_000_001 },
        },
      },
      "en",
      m,
    );
    expect(invalidTimeView.provider?.native.coverageNote).toBe("Partial");
  });

  it("respects summary updates and removals across detail and shell streams in either delivery order", () => {
    const browserOff = {
      version: 1 as const,
      revision: 2,
      off: ["browser" as const],
      unknownOffCount: 0,
      restrictedWork: "active" as const,
    };
    const updatedOff = {
      version: 1 as const,
      revision: 3,
      off: ["browser" as const, "issues" as const],
      unknownOffCount: 0,
      restrictedWork: "active" as const,
    };
    const emptySummary = {
      version: 1 as const,
      revision: 1,
      off: [],
      unknownOffCount: 0,
      restrictedWork: "inactive" as const,
    };

    // Falls back to shell when detail is not loaded yet.
    expect(
      selectDirectToolkitPolicySummary({
        detail: null,
        shell: { source: { toolkitPolicySummary: browserOff }, sequence: 10 },
      }),
    ).toEqual({ summary: browserOff, present: true, source: "shell" });

    // Detail drops summary first while shell still holds stale revision: must NOT show stale 1 off.
    const detailRemovedFirst = selectDirectToolkitPolicySummary({
      detail: { thread: { id: "t1" }, sequence: 20 },
      shell: { source: { toolkitPolicySummary: browserOff }, sequence: 10 },
    });
    expect(detailRemovedFirst).toEqual({ summary: undefined, present: false, source: "detail" });
    expect(
      presentThreadToolsState(
        { status: "collapsed" },
        { locale: "en", resolve: m, collapsedSummary: detailRemovedFirst.summary },
      ).badgeLabel,
    ).toBeNull();

    // Even without sequences, a loaded authoritative detail omitting the field never falls back to stale shell.
    expect(
      selectDirectToolkitPolicySummary({
        detail: { thread: { id: "t1" } },
        shell: { source: { toolkitPolicySummary: browserOff } },
      }),
    ).toEqual({ summary: undefined, present: false, source: "detail" });

    // Shell drops summary first while detail still holds an earlier sequence: newer shell removal wins.
    expect(
      selectDirectToolkitPolicySummary({
        detail: { thread: { toolkitPolicySummary: browserOff }, sequence: 10 },
        shell: { source: { id: "t1" }, sequence: 20 },
      }),
    ).toEqual({ summary: undefined, present: false, source: "shell" });

    // Updates delivered on shell before detail, and on detail before shell.
    expect(
      selectDirectToolkitPolicySummary({
        detail: { thread: { toolkitPolicySummary: browserOff }, sequence: 10 },
        shell: { source: { toolkitPolicySummary: updatedOff }, sequence: 15 },
      }),
    ).toEqual({ summary: updatedOff, present: true, source: "shell" });
    expect(
      selectDirectToolkitPolicySummary({
        detail: { thread: { toolkitPolicySummary: updatedOff }, sequence: 15 },
        shell: { source: { toolkitPolicySummary: browserOff }, sequence: 10 },
      }),
    ).toEqual({ summary: updatedOff, present: true, source: "detail" });

    // Removal of an explicitly present empty summary preserves the presence transition in both orders.
    expect(
      selectDirectToolkitPolicySummary({
        detail: { thread: { toolkitPolicySummary: emptySummary }, sequence: 10 },
        shell: { source: { toolkitPolicySummary: emptySummary }, sequence: 10 },
      }),
    ).toEqual({ summary: emptySummary, present: true, source: "detail" });
    expect(
      selectDirectToolkitPolicySummary({
        detail: { thread: { id: "t1" }, sequence: 12 },
        shell: { source: { toolkitPolicySummary: emptySummary }, sequence: 10 },
      }),
    ).toEqual({ summary: undefined, present: false, source: "detail" });
    expect(
      selectDirectToolkitPolicySummary({
        detail: { thread: { toolkitPolicySummary: emptySummary }, sequence: 10 },
        shell: { source: { id: "t1" }, sequence: 12 },
      }),
    ).toEqual({ summary: undefined, present: false, source: "shell" });
  });

  it("resolves provider-native children to their owning thread target and flags unavailable attribution", () => {
    const ownerId = ThreadId.make("owner-thread");
    const childId = ThreadId.make("native-child-thread");
    const grandChildId = ThreadId.make("native-grandchild-thread");
    const orphanId = ThreadId.make("native-orphan-thread");

    const ownerThread: NativeChildAttributionThread = {
      id: ownerId,
      creationSource: "mobile",
      lineage: { rootThreadId: ownerId, parentThreadId: null, relationshipToParent: null },
    };
    const childThread: NativeChildAttributionThread = {
      id: childId,
      creationSource: "provider",
      lineage: {
        rootThreadId: ownerId,
        parentThreadId: ownerId,
        relationshipToParent: "subagent",
      },
    };
    const grandChildThread: NativeChildAttributionThread = {
      id: grandChildId,
      creationSource: "provider",
      lineage: {
        rootThreadId: ownerId,
        parentThreadId: childId,
        relationshipToParent: "subagent",
      },
    };
    const orphanThread: NativeChildAttributionThread = {
      id: orphanId,
      creationSource: "provider",
      lineage: {
        rootThreadId: orphanId,
        parentThreadId: null,
        relationshipToParent: "subagent",
      },
    };
    const index = new Map<ThreadId, NativeChildAttributionThread>([
      [ownerId, ownerThread],
      [childId, childThread],
      [grandChildId, grandChildThread],
      [orphanId, orphanThread],
    ]);

    expect(
      resolveThreadToolsTarget({
        threadId: ownerId,
        thread: ownerThread,
        lookupThread: (id) => index.get(id),
      }),
    ).toEqual({ kind: "direct", threadId: ownerId, isNativeChild: false });

    // Direct native child queries owner thread, NOT child thread.
    expect(
      resolveThreadToolsTarget({
        threadId: childId,
        thread: childThread,
        lookupThread: (id) => index.get(id),
      }),
    ).toEqual({ kind: "direct", threadId: ownerId, isNativeChild: true });

    // Nested native child walks up to the owning non-native thread.
    expect(
      resolveThreadToolsTarget({
        threadId: grandChildId,
        thread: grandChildThread,
        lookupThread: (id) => index.get(id),
      }),
    ).toEqual({ kind: "direct", threadId: ownerId, isNativeChild: true });

    // Native child without parent attribution yields explicit unknown state and never queries child.
    expect(
      resolveThreadToolsTarget({
        threadId: orphanId,
        thread: orphanThread,
        lookupThread: (id) => index.get(id),
      }),
    ).toEqual({ kind: "attribution_unavailable", isNativeChild: true });

    // Missing immediate parent or absent lookup is never treated as a verified direct owner.
    expect(
      resolveThreadToolsTarget({
        threadId: childId,
        thread: childThread,
        lookupThread: () => undefined,
      }),
    ).toEqual({ kind: "attribution_unavailable", isNativeChild: true });
    expect(
      resolveThreadToolsTarget({
        threadId: childId,
        thread: childThread,
      }),
    ).toEqual({ kind: "attribution_unavailable", isNativeChild: true });

    // Nested native grandchild with an absent intermediate ancestor returns unavailable even when
    // rootThreadId is present, because the missing row could be another native child or a separate owner.
    const missingIntermediateId = ThreadId.make("missing-native-parent");
    const strandedGrandChildId = ThreadId.make("native-grandchild-missing-parent");
    const strandedGrandChild: NativeChildAttributionThread = {
      id: strandedGrandChildId,
      creationSource: "provider",
      lineage: {
        rootThreadId: ownerId,
        parentThreadId: missingIntermediateId,
        relationshipToParent: "subagent",
      },
    };
    const indexWithOnlyOwner = new Map<ThreadId, NativeChildAttributionThread>([
      [ownerId, ownerThread],
      [strandedGrandChildId, strandedGrandChild],
    ]);
    expect(
      resolveThreadToolsTarget({
        threadId: strandedGrandChildId,
        thread: strandedGrandChild,
        lookupThread: () => undefined,
      }),
    ).toEqual({ kind: "attribution_unavailable", isNativeChild: true });
    expect(
      resolveThreadToolsTarget({
        threadId: strandedGrandChildId,
        thread: strandedGrandChild,
        lookupThread: (id) => indexWithOnlyOwner.get(id),
      }),
    ).toEqual({ kind: "attribution_unavailable", isNativeChild: true });

    // Multi-hop chain where an ancestor two hops up is missing still returns unavailable.
    const greatGrandChildId = ThreadId.make("native-great-grandchild");
    const greatGrandChild: NativeChildAttributionThread = {
      id: greatGrandChildId,
      creationSource: "provider",
      lineage: {
        rootThreadId: ownerId,
        parentThreadId: strandedGrandChildId,
        relationshipToParent: "subagent",
      },
    };
    expect(
      resolveThreadToolsTarget({
        threadId: greatGrandChildId,
        thread: greatGrandChild,
        lookupThread: (id) => indexWithOnlyOwner.get(id),
      }),
    ).toEqual({ kind: "attribution_unavailable", isNativeChild: true });

    // Cyclic chains (self-cycle, 2-cycle, or cycle above the current child) return unavailable.
    const selfCycleId = ThreadId.make("native-self-cycle");
    const selfCycleThread: NativeChildAttributionThread = {
      id: selfCycleId,
      creationSource: "provider",
      lineage: {
        rootThreadId: selfCycleId,
        parentThreadId: selfCycleId,
        relationshipToParent: "subagent",
      },
    };
    const cycleAId = ThreadId.make("native-cycle-a");
    const cycleBId = ThreadId.make("native-cycle-b");
    const cycleDescendantId = ThreadId.make("native-cycle-descendant");
    const cycleIndex = new Map<ThreadId, NativeChildAttributionThread>([
      [selfCycleId, selfCycleThread],
      [
        cycleAId,
        {
          id: cycleAId,
          creationSource: "provider",
          lineage: {
            rootThreadId: cycleAId,
            parentThreadId: cycleBId,
            relationshipToParent: "subagent",
          },
        },
      ],
      [
        cycleBId,
        {
          id: cycleBId,
          creationSource: "provider",
          lineage: {
            rootThreadId: cycleAId,
            parentThreadId: cycleAId,
            relationshipToParent: "subagent",
          },
        },
      ],
      [
        cycleDescendantId,
        {
          id: cycleDescendantId,
          creationSource: "provider",
          lineage: {
            rootThreadId: cycleAId,
            parentThreadId: cycleAId,
            relationshipToParent: "subagent",
          },
        },
      ],
    ]);
    expect(
      resolveThreadToolsTarget({
        threadId: selfCycleId,
        thread: selfCycleThread,
        lookupThread: (id) => cycleIndex.get(id),
      }),
    ).toEqual({ kind: "attribution_unavailable", isNativeChild: true });
    expect(
      resolveThreadToolsTarget({
        threadId: cycleAId,
        thread: cycleIndex.get(cycleAId),
        lookupThread: (id) => cycleIndex.get(id),
      }),
    ).toEqual({ kind: "attribution_unavailable", isNativeChild: true });
    expect(
      resolveThreadToolsTarget({
        threadId: cycleDescendantId,
        thread: cycleIndex.get(cycleDescendantId),
        lookupThread: (id) => cycleIndex.get(id),
      }),
    ).toEqual({ kind: "attribution_unavailable", isNativeChild: true });

    // A non-native delegated subagent is its own verified owner; walking stops there rather than jumping to root.
    const delegatedSubagentId = ThreadId.make("delegated-subagent");
    const delegatedChildId = ThreadId.make("native-child-of-delegated");
    const delegatedIndex = new Map<ThreadId, NativeChildAttributionThread>([
      [ownerId, ownerThread],
      [
        delegatedSubagentId,
        {
          id: delegatedSubagentId,
          creationSource: "mcp",
          lineage: {
            rootThreadId: ownerId,
            parentThreadId: ownerId,
            relationshipToParent: "subagent",
          },
        },
      ],
      [
        delegatedChildId,
        {
          id: delegatedChildId,
          creationSource: "provider",
          lineage: {
            rootThreadId: ownerId,
            parentThreadId: delegatedSubagentId,
            relationshipToParent: "subagent",
          },
        },
      ],
    ]);
    expect(
      resolveThreadToolsTarget({
        threadId: delegatedChildId,
        thread: delegatedIndex.get(delegatedChildId),
        lookupThread: (id) => delegatedIndex.get(id),
      }),
    ).toEqual({ kind: "direct", threadId: delegatedSubagentId, isNativeChild: true });

    const unavailablePresented = presentThreadToolsState(
      { status: "collapsed" },
      { locale: "en", resolve: m, expanded: true, attributionUnavailable: true },
    );
    expect(unavailablePresented.badgeLabel).toBe("Unknown");
    expect(unavailablePresented.banner?.text).toContain("attribution is unavailable");
    expect(unavailablePresented.snapshotView).toBeNull();
    expect(unavailablePresented.canRefresh).toBe(false);
  });
});
