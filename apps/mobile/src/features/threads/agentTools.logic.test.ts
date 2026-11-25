import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  ThreadId,
  ThreadToolsSnapshot,
  type ThreadToolsGroupId,
} from "@t3tools/contracts";
import {
  INITIAL_TOOLKIT_POLICY_SUMMARY_TRACKER,
  advanceToolkitPolicySummaryTracker,
  resolveThreadToolsTarget,
  selectLinkedThreadToolsState,
  selectThreadToolkitPolicySummary,
  type ThreadToolsLineageLookupRow,
} from "@t3tools/client-runtime/state/thread-tools";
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
  resolveDirectFixtureState,
  shouldStackToolsRow,
  THREAD_TOOLS_COPY,
} from "./agentTools.logic";

const decodeSnapshot = Schema.decodeUnknownSync(ThreadToolsSnapshot);

describe("agentTools.logic", () => {
  it("maps every Package A copy key to a non-empty localized message", () => {
    const keys: ReadonlyArray<ThreadToolsCopyKey> = [
      "loading",
      "unsupported",
      "forbidden",
      "unattributable",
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

  it("gates direct fixtures on expansion, capability v1, and orchestration:read scope and never leaks owner data", () => {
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

    // Linked selector matches shared contract cleanly.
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

  it("decodes optional toolkitPolicySummary from a thread payload safely via shared selector", () => {
    expect(selectThreadToolkitPolicySummary(null)).toBeUndefined();
    expect(selectThreadToolkitPolicySummary({ id: "t1" })).toBeUndefined();
    expect(
      selectThreadToolkitPolicySummary({ toolkitPolicySummary: { bad: true } }),
    ).toBeUndefined();
    expect(
      selectThreadToolkitPolicySummary({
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

    // Unsupported policy edit copy stays read-only and never suggests switching.
    const unsupportedPolicyView = presentDirectToolsSnapshot(
      {
        ...threadToolsReadFixtures.ownerWarm.state.snapshot,
        policy: {
          ...threadToolsReadFixtures.ownerWarm.state.snapshot.policy,
          edit: "unsupported",
        },
      },
      "en",
      m,
    );
    expect(unsupportedPolicyView.policyReadOnlyNote).toBe(
      "Tool inspection is read-only on this environment.",
    );
    expect(unsupportedPolicyView.policyReadOnlyNote.toLowerCase()).not.toContain("switch");

    // Retained samples carry explicit sample time and connection generation provenance.
    const stalePresented = presentThreadToolsState(threadToolsReadFixtures.stale.state, {
      locale: "en",
      resolve: m,
    });
    expect(stalePresented.retainedSampleNotice).toMatch(/Earlier sample.*#4/);
    const errorWithPrevious = presentThreadToolsState(
      {
        status: "error",
        reason: "unavailable",
        previous: threadToolsReadFixtures.ownerWarm.state.snapshot,
      },
      { locale: "en", resolve: m },
    );
    expect(errorWithPrevious.retainedSampleNotice).toMatch(/Earlier sample.*#4/);
  });

  it("keeps native-child note visible and avoids double-mounting reads across sheet and column", () => {
    const nativeChild = presentDirectToolsSnapshot(
      threadToolsReadFixtures.ownerWarm.state.snapshot,
      "en",
      m,
      { isNativeChild: true },
    );
    expect(nativeChild.nativeChildNote).toBe("Follows the owning thread's read-only tool gate.");

    const readActiveCases: ReadonlyArray<{
      readonly label: string;
      readonly input: Parameters<typeof isAgentInspectorReadActive>[0];
      readonly expected: boolean;
    }> = [
      {
        label: "folded sheet active while open without column",
        input: {
          inSheet: true,
          sheetOpen: true,
          columnSupported: false,
          auxiliaryPaneVisible: false,
          nativeColumnVisible: false,
        },
        expected: true,
      },
      {
        label: "folded sheet inactive once closed",
        input: {
          inSheet: true,
          sheetOpen: false,
          columnSupported: false,
          auxiliaryPaneVisible: false,
          nativeColumnVisible: false,
        },
        expected: false,
      },
      {
        label: "folded sheet inactive after unfolding into column",
        input: {
          inSheet: true,
          sheetOpen: true,
          columnSupported: true,
          auxiliaryPaneVisible: true,
          nativeColumnVisible: true,
        },
        expected: false,
      },
      {
        label: "column active when supported, visible in layout, and shown natively",
        input: {
          inSheet: false,
          sheetOpen: false,
          columnSupported: true,
          auxiliaryPaneVisible: true,
          nativeColumnVisible: true,
        },
        expected: true,
      },
      {
        label: "column inactive when hidden in layout",
        input: {
          inSheet: false,
          sheetOpen: false,
          columnSupported: true,
          auxiliaryPaneVisible: false,
          nativeColumnVisible: false,
        },
        expected: false,
      },
      {
        label:
          "native-first collapse or hidden tab stops column reads even while wide metrics remain true",
        input: {
          inSheet: false,
          sheetOpen: false,
          columnSupported: true,
          auxiliaryPaneVisible: true,
          nativeColumnVisible: false,
        },
        expected: false,
      },
      {
        label: "column inactive when unsupported and hidden",
        input: {
          inSheet: false,
          sheetOpen: false,
          columnSupported: false,
          auxiliaryPaneVisible: false,
          nativeColumnVisible: false,
        },
        expected: false,
      },
      {
        label: "unsupported column never reads even if auxiliaryPaneVisible lags behind collapse",
        input: {
          inSheet: false,
          sheetOpen: false,
          columnSupported: false,
          auxiliaryPaneVisible: true,
          nativeColumnVisible: true,
        },
        expected: false,
      },
      {
        label: "column inactive while narrow sheet is open",
        input: {
          inSheet: false,
          sheetOpen: true,
          columnSupported: false,
          auxiliaryPaneVisible: false,
          nativeColumnVisible: false,
        },
        expected: false,
      },
    ];
    for (const testCase of readActiveCases) {
      expect(isAgentInspectorReadActive(testCase.input), testCase.label).toBe(testCase.expected);
    }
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

  it("uses the shared policy-summary observer across detail and shell streams in either delivery order", () => {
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

    const observe = (input: Parameters<typeof advanceToolkitPolicySummaryTracker>[1]) =>
      advanceToolkitPolicySummaryTracker(INITIAL_TOOLKIT_POLICY_SUMMARY_TRACKER, input).observation;

    // Falls back to shell when detail is not loaded yet.
    expect(
      observe({
        detail: null,
        shell: { source: { toolkitPolicySummary: browserOff }, sequence: 10 },
      }),
    ).toMatchObject({ summary: browserOff, present: true, source: "shell" });

    // Detail drops summary first while shell still holds stale revision: must NOT show stale 1 off.
    const detailRemovedFirst = observe({
      detail: { source: { id: "t1" }, sequence: 20 },
      shell: { source: { toolkitPolicySummary: browserOff }, sequence: 10 },
    });
    expect(detailRemovedFirst).toMatchObject({
      summary: undefined,
      present: false,
      source: "detail",
    });
    expect(
      presentThreadToolsState(
        { status: "collapsed" },
        { locale: "en", resolve: m, collapsedSummary: detailRemovedFirst.summary },
      ).badgeLabel,
    ).toBeNull();

    // Even without sequences, a loaded authoritative detail omitting the field never falls back to stale shell.
    expect(
      observe({
        detail: { source: { id: "t1" } },
        shell: { source: { toolkitPolicySummary: browserOff } },
      }),
    ).toMatchObject({ summary: undefined, present: false, source: "detail" });

    // Shell drops summary first while detail still holds an earlier sequence: newer shell removal wins.
    expect(
      observe({
        detail: { source: { toolkitPolicySummary: browserOff }, sequence: 10 },
        shell: { source: { id: "t1" }, sequence: 20 },
      }),
    ).toMatchObject({ summary: undefined, present: false, source: "shell" });

    // Updates delivered on shell before detail, and on detail before shell.
    expect(
      observe({
        detail: { source: { toolkitPolicySummary: browserOff }, sequence: 10 },
        shell: { source: { toolkitPolicySummary: updatedOff }, sequence: 15 },
      }),
    ).toMatchObject({ summary: updatedOff, present: true, source: "shell" });
    expect(
      observe({
        detail: { source: { toolkitPolicySummary: updatedOff }, sequence: 15 },
        shell: { source: { toolkitPolicySummary: browserOff }, sequence: 10 },
      }),
    ).toMatchObject({ summary: updatedOff, present: true, source: "detail" });

    // Removal of an explicitly present empty summary preserves the presence transition in both orders.
    expect(
      observe({
        detail: { source: { toolkitPolicySummary: emptySummary }, sequence: 10 },
        shell: { source: { toolkitPolicySummary: emptySummary }, sequence: 10 },
      }),
    ).toMatchObject({ summary: emptySummary, present: true, source: "detail" });
    expect(
      observe({
        detail: { source: { id: "t1" }, sequence: 12 },
        shell: { source: { toolkitPolicySummary: emptySummary }, sequence: 10 },
      }),
    ).toMatchObject({ summary: undefined, present: false, source: "detail" });
    expect(
      observe({
        detail: { source: { toolkitPolicySummary: emptySummary }, sequence: 10 },
        shell: { source: { id: "t1" }, sequence: 12 },
      }),
    ).toMatchObject({ summary: undefined, present: false, source: "shell" });
  });

  it("resolves provider-native children through the shared resolver and presents unavailable attribution", () => {
    const ownerId = ThreadId.make("owner-thread");
    const childId = ThreadId.make("native-child-thread");
    const grandChildId = ThreadId.make("native-grandchild-thread");
    const orphanId = ThreadId.make("native-orphan-thread");

    const ownerThread: ThreadToolsLineageLookupRow = {
      id: ownerId,
      creationSource: "mobile",
      lineage: { rootThreadId: ownerId, parentThreadId: null, relationshipToParent: null },
    };
    const childThread: ThreadToolsLineageLookupRow = {
      id: childId,
      creationSource: "provider",
      lineage: {
        rootThreadId: ownerId,
        parentThreadId: ownerId,
        relationshipToParent: "subagent",
      },
    };
    const grandChildThread: ThreadToolsLineageLookupRow = {
      id: grandChildId,
      creationSource: "provider",
      lineage: {
        rootThreadId: ownerId,
        parentThreadId: childId,
        relationshipToParent: "subagent",
      },
    };
    const orphanThread: ThreadToolsLineageLookupRow = {
      id: orphanId,
      creationSource: "provider",
      lineage: {
        rootThreadId: orphanId,
        parentThreadId: null,
        relationshipToParent: "subagent",
      },
    };
    const index = new Map<ThreadId, ThreadToolsLineageLookupRow>([
      [ownerId, ownerThread],
      [childId, childThread],
      [grandChildId, grandChildThread],
      [orphanId, orphanThread],
    ]);

    expect(resolveThreadToolsTarget(ownerId, (id) => index.get(id))).toEqual({
      kind: "self",
      targetThreadId: ownerId,
    });
    expect(resolveThreadToolsTarget(childId, (id) => index.get(id))).toEqual({
      kind: "owning_thread",
      targetThreadId: ownerId,
    });
    expect(resolveThreadToolsTarget(grandChildId, (id) => index.get(id))).toEqual({
      kind: "owning_thread",
      targetThreadId: ownerId,
    });
    expect(resolveThreadToolsTarget(orphanId, (id) => index.get(id))).toEqual({
      kind: "unattributable",
    });
    expect(
      resolveThreadToolsTarget(childId, (id) => (id === childId ? childThread : undefined)),
    ).toEqual({ kind: "unattributable" });

    // A non-native delegated subagent is its own verified owner; walking stops there rather than jumping to root.
    const delegatedSubagentId = ThreadId.make("delegated-subagent");
    const delegatedChildId = ThreadId.make("native-child-of-delegated");
    const delegatedIndex = new Map<ThreadId, ThreadToolsLineageLookupRow>([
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
    expect(resolveThreadToolsTarget(delegatedChildId, (id) => delegatedIndex.get(id))).toEqual({
      kind: "owning_thread",
      targetThreadId: delegatedSubagentId,
    });

    const unavailablePresented = presentThreadToolsState(
      { status: "collapsed" },
      { locale: "en", resolve: m, expanded: true, attributionUnavailable: true },
    );
    expect(unavailablePresented.badgeLabel).toBe("Unknown");
    expect(unavailablePresented.banner?.text).toContain("attribution is unavailable");
    expect(unavailablePresented.snapshotView).toBeNull();
    expect(unavailablePresented.canRefresh).toBe(false);

    // Temporary session lookup failure is retryable and distinct from forbidden.
    const lookupFailed = presentThreadToolsState(
      { status: "error", reason: "permission_check_failed" },
      { locale: "en", resolve: m },
    );
    expect(lookupFailed.canRetry).toBe(true);
    expect(lookupFailed.canRefresh).toBe(false);
    expect(lookupFailed.banner?.text).toBe(
      "Could not verify session permissions. Retry to check again.",
    );
    expect(
      describeToolsReadAnnouncement({ status: "error", reason: "permission_check_failed" }, m),
    ).toBe("Could not verify session permissions. Retry to check again.");

    const forbiddenPresented = presentThreadToolsState(
      { status: "forbidden" },
      { locale: "en", resolve: m },
    );
    expect(forbiddenPresented.canRetry).toBe(false);
    expect(forbiddenPresented.banner?.text).not.toBe(lookupFailed.banner?.text);
  });
});
