import { describe, expect, it } from "vite-plus/test";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";

import {
  canForkProjectedAssistantItem,
  deriveThreadQueueWorkflowState,
  findHeldManagedHost,
  getUserQueuedThreadRuns,
  presentHeldThreadQueue,
  resolveLatestMergeBackRun,
  threadSupportsProviderHandoff,
} from "./threadWorkflows.ts";

const capabilities = (input?: {
  readonly queued?: boolean;
  readonly steer?: boolean;
  readonly restartSteer?: boolean;
  readonly nativeFork?: boolean;
  readonly portableFork?: boolean;
}) =>
  ({
    turns: {
      supportsQueuedMessages: input?.queued ?? false,
      supportsActiveSteering: input?.steer ?? false,
      supportsSteeringByInterruptRestart: input?.restartSteer ?? false,
    },
    threads: {
      canForkThread: input?.nativeFork ?? false,
      canForkFromTurn: input?.nativeFork ?? false,
    },
    identity: { nativeThreadIds: input?.nativeFork ? "strong" : "none" },
    context: { supportsFullThreadHandoff: input?.portableFork ?? false },
  }) as never;

describe("thread workflows", () => {
  it("skips message history classification when no runs are queued", () => {
    let metadataReads = 0;
    const message = {
      id: "message",
      get delegatedCompletion() {
        metadataReads++;
        return undefined;
      },
    };
    const projection = {
      runs: [{ id: "active", status: "running", userMessageId: "message", ordinal: 1 }],
      messages: [message],
    } as never;

    expect(getUserQueuedThreadRuns(projection)).toEqual([]);
    expect(metadataReads).toBe(0);
  });

  it("allows a completed thread to switch providers after its session detaches", () => {
    const projection = {
      thread: {
        id: "thread",
        activeProviderThreadId: "provider-thread",
        modelSelection: { instanceId: "cursor", model: "grok-4.7" },
      },
      runs: [{ id: "run", status: "completed" }],
      providerSessions: [],
      providerThreads: [
        {
          id: "provider-thread",
          appThreadId: "thread",
          providerInstanceId: "cursor",
          providerSessionId: "detached-session",
          nativeThreadRef: { driver: "cursor", nativeId: "agent-123", strength: "strong" },
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;

    expect(threadSupportsProviderHandoff(projection)).toBe(true);
    expect(
      threadSupportsProviderHandoff({
        ...projection,
        runs: [{ ...projection.runs[0]!, status: "running" }],
      }),
    ).toBe(false);
    expect(
      threadSupportsProviderHandoff({
        ...projection,
        providerThreads: [{ ...projection.providerThreads[0]!, nativeThreadRef: null }],
      }),
    ).toBe(true);
    expect(threadSupportsProviderHandoff({ ...projection, providerThreads: [] })).toBe(false);
  });

  it("sorts queued messages and gates promotion from capabilities", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread" },
      runs: [
        {
          id: "active",
          status: "running",
          providerThreadId: "provider-thread",
          activeAttemptId: "attempt-active",
          ordinal: 1,
        },
        { id: "later", status: "queued", userMessageId: "message-later", ordinal: 3 },
        {
          id: "first",
          status: "queued",
          userMessageId: "message-first",
          ordinal: 2,
          queuePosition: 1,
        },
      ],
      messages: [
        {
          id: "message-first",
          text: "First",
          attachments: [
            {
              type: "image",
              id: "attachment-first",
              name: "first.png",
              mimeType: "image/png",
              sizeBytes: 64,
            },
          ],
        },
        { id: "message-later", text: "Later" },
      ],
      providerTurns: [
        {
          id: "provider-turn-active",
          runAttemptId: "attempt-active",
          status: "running",
        },
      ],
      providerThreads: [
        {
          id: "provider-thread",
          appThreadId: "thread",
          providerSessionId: "provider-session",
        },
      ],
      providerSessions: [
        {
          id: "provider-session",
          status: "running",
          capabilities: capabilities({ queued: true, restartSteer: true }),
        },
      ],
    } as never);

    expect(state.queuedRuns.map(({ run, text }) => [run.id, text])).toEqual([
      ["first", "First"],
      ["later", "Later"],
    ]);
    expect(state.queuedRuns.map(({ attachments }) => attachments.map(({ id }) => id))).toEqual([
      ["attachment-first"],
      [],
    ]);
    expect(state.activeRun?.id).toBe("active");
    expect(state.canPromoteToSteer).toBe(true);
    expect(state.canSendNow).toBe(false);
  });

  it.each(["completed", "interrupted", "cancelled", "failed"])(
    "allows sending a held message after a %s turn without a live session",
    (status) => {
      const state = deriveThreadQueueWorkflowState({
        thread: { id: "thread", activeProviderThreadId: null },
        runs: [
          { id: "previous", status, ordinal: 1 },
          { id: "queued", status: "queued", userMessageId: "message", ordinal: 2, queueHeld: true },
        ],
        messages: [{ id: "message", text: "Send this" }],
        providerThreads: [],
        providerTurns: [],
        providerSessions: [],
      } as never);

      expect(state.canSendNow).toBe(true);
      expect(state.canPromoteToSteer).toBe(false);
      expect(state.isHeld).toBe(true);
    },
  );

  it.each(["preparing", "starting", "running", "waiting"])(
    "does not offer send now while a turn is %s",
    (status) => {
      const state = deriveThreadQueueWorkflowState({
        thread: { id: "thread", activeProviderThreadId: null },
        runs: [{ id: "active", status, ordinal: 1 }],
        messages: [],
        providerThreads: [],
        providerTurns: [],
        providerSessions: [],
      } as never);

      expect(state.canSendNow).toBe(false);
    },
  );

  it("offers to skip a running compaction even when the provider cannot steer", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: null },
      runs: [
        { id: "compact", status: "running", userMessageId: "message-compact", ordinal: 1 },
        { id: "queued", status: "queued", userMessageId: "message-queued", ordinal: 2 },
      ],
      messages: [
        { id: "message-compact", role: "user", text: "/compact", attachments: [] },
        { id: "message-queued", role: "user", text: "Next", attachments: [] },
      ],
      providerThreads: [],
      providerTurns: [],
      providerSessions: [],
    } as never);

    expect(state.canPromoteToSteer).toBe(true);
    expect(state.promoteSkipsCompaction).toBe(true);
  });

  it("keeps held messages visible and clears the hold when they leave the queue", () => {
    for (const status of ["queued", "cancelled", "starting"] as const) {
      const state = deriveThreadQueueWorkflowState({
        thread: { id: "thread", activeProviderThreadId: null },
        runs: [{ id: "held", status, userMessageId: "message", ordinal: 1, queueHeld: true }],
        messages: [{ id: "message", text: "Saved message" }],
        providerThreads: [],
        providerTurns: [],
        providerSessions: [],
      } as never);
      expect(state.isHeld).toBe(status === "queued");
      expect(state.queuedRuns.map(({ text }) => text)).toEqual(
        status === "queued" ? ["Saved message"] : [],
      );
    }
  });

  it("hides automatic completion delivery from the visible queue", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: null },
      runs: [
        {
          id: "provider-wake",
          status: "queued",
          userMessageId: "provider-wake",
          ordinal: 4,
          queuePosition: 3,
        },
        {
          id: "automatic",
          status: "queued",
          userMessageId: "message-automatic",
          ordinal: 2,
          queuePosition: 1,
        },
        {
          id: "visible",
          status: "queued",
          userMessageId: "message-visible",
          ordinal: 3,
          queuePosition: 2,
        },
      ],
      messages: [
        {
          id: "provider-wake",
          text: "Model-facing text",
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Monitor updated",
          },
        },
        {
          id: "message-automatic",
          text: "A delegated task reached a terminal state.",
          delegatedCompletion: {
            generation: 1,
            parentRunId: "run:parent",
            taskIds: ["task:child"],
          },
        },
        { id: "message-visible", text: "Visible queued message" },
      ],
      providerTurns: [],
      providerThreads: [],
      providerSessions: [],
    } as never);

    expect(state.queuedRuns.map(({ run, text }) => [run.id, text])).toEqual([
      ["visible", "Visible queued message"],
    ]);
  });

  it("removes only the promoted head from the visible queue", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread" },
      runs: [
        {
          id: "promoted",
          status: "starting",
          userMessageId: "message-promoted",
          providerThreadId: "provider-thread",
          ordinal: 2,
          queuePosition: null,
        },
        {
          id: "still-queued",
          status: "queued",
          userMessageId: "message-still-queued",
          providerThreadId: "provider-thread",
          ordinal: 3,
          queuePosition: 2,
        },
      ],
      messages: [
        { id: "message-promoted", text: "Run now" },
        { id: "message-still-queued", text: "Wait longer" },
      ],
      providerTurns: [],
      providerThreads: [],
      providerSessions: [],
    } as never);

    expect(state.activeRun?.id).toBe("promoted");
    expect(state.queuedRuns.map(({ run, text }) => [run.id, text])).toEqual([
      ["still-queued", "Wait longer"],
    ]);
  });

  it.each(["preparing", "starting", "waiting"] as const)(
    "defers steering during setup and blocks it while waiting (%s)",
    (status) => {
      const state = deriveThreadQueueWorkflowState({
        thread: { id: "thread", activeProviderThreadId: "provider-thread" },
        runs: [
          {
            id: "active",
            status,
            providerThreadId: "provider-thread",
            activeAttemptId: "attempt-active",
            ordinal: 1,
          },
          { id: "queued", status: "queued", userMessageId: "message", ordinal: 2 },
        ],
        messages: [{ id: "message", text: "Queued" }],
        providerTurns: [
          {
            id: "provider-turn-active",
            runAttemptId: "attempt-active",
            status: status === "waiting" ? "completed" : "starting",
          },
        ],
        providerThreads: [
          {
            id: "provider-thread",
            appThreadId: "thread",
            providerSessionId: "provider-session",
          },
        ],
        providerSessions: [
          {
            id: "provider-session",
            status: "running",
            capabilities: capabilities({ queued: true, steer: true }),
          },
        ],
      } as never);

      expect(state.canPromoteToSteer).toBe(status !== "waiting");
    },
  );

  it("allows native, portable, and capability-unknown exact-run forks", () => {
    const projectedItem = {
      item: { type: "assistant_message", runId: "run", status: "completed" },
    } as never;

    expect(
      canForkProjectedAssistantItem({
        projectedItem,
        capabilities: capabilities({ nativeFork: true }),
      }),
    ).toBe(true);
    expect(
      canForkProjectedAssistantItem({
        projectedItem,
        capabilities: capabilities({ portableFork: true }),
      }),
    ).toBe(true);
    expect(canForkProjectedAssistantItem({ projectedItem })).toBe(true);
    expect(
      canForkProjectedAssistantItem({
        projectedItem: {
          item: { type: "assistant_message", runId: "run", status: "running" },
        } as never,
      }),
    ).toBe(false);
  });

  it("merges the newest provider-finished run while checkpoint capture is pending", () => {
    const projection = {
      runs: [
        { id: "newest-queued", status: "queued", ordinal: 3 },
        { id: "older-completed", status: "completed", ordinal: 1 },
        { id: "newest-finished", status: "waiting", ordinal: 2 },
      ],
    } as never;

    expect(resolveLatestMergeBackRun(projection)?.id).toBe("newest-finished");
  });

  it.each(["preparing", "starting", "running"] as const)(
    "does not merge older history while a newer run is %s",
    (status) => {
      const projection = {
        runs: [
          { id: "older-completed", status: "completed", ordinal: 1 },
          { id: "newer-active", status, ordinal: 2 },
        ],
      } as never;

      expect(resolveLatestMergeBackRun(projection)).toBeNull();
    },
  );

  it("blocks queue dispatch and steering while an original or queued run has unresolved recovery", () => {
    const blockedOriginal = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: null },
      runs: [
        {
          id: "original",
          status: "interrupted",
          ordinal: 1,
          managedHostRecovery: {
            state: "blocked",
            blocker: "credential-unavailable",
            retryable: true,
          },
        },
        { id: "queued", status: "queued", userMessageId: "message", ordinal: 2, queueHeld: true },
      ],
      messages: [{ id: "message", text: "Follow up" }],
      providerThreads: [],
      providerTurns: [],
      providerSessions: [],
    } as never);
    expect(blockedOriginal.isHeld).toBe(true);
    expect(blockedOriginal.canSendNow).toBe(false);
    expect(blockedOriginal.canPromoteToSteer).toBe(false);
    expect(blockedOriginal.canResumeQueue).toBe(false);
    expect(blockedOriginal.queueActionBlockedRecovery).toEqual({
      state: "blocked",
      blocker: "credential-unavailable",
      retryable: true,
    });

    const reconnectingRunning = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread" },
      runs: [
        {
          id: "active",
          status: "running",
          providerThreadId: "provider-thread",
          activeAttemptId: "attempt-active",
          ordinal: 1,
          managedHostRecovery: { state: "reconnecting" },
        },
        { id: "queued", status: "queued", userMessageId: "message", ordinal: 2 },
      ],
      messages: [{ id: "message", text: "Steer me" }],
      providerTurns: [{ id: "turn", runAttemptId: "attempt-active", status: "running" }],
      providerThreads: [
        { id: "provider-thread", appThreadId: "thread", providerSessionId: "session" },
      ],
      providerSessions: [
        {
          id: "session",
          status: "running",
          capabilities: capabilities({ queued: true, steer: true }),
        },
      ],
    } as never);
    expect(reconnectingRunning.canPromoteToSteer).toBe(false);
    expect(reconnectingRunning.canSendNow).toBe(false);
    expect(reconnectingRunning.queueActionBlockedRecovery).toEqual({ state: "reconnecting" });

    const reconciledFailureHold = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: null },
      runs: [
        { id: "original", status: "failed", ordinal: 1 },
        {
          id: "queued",
          status: "queued",
          userMessageId: "message",
          ordinal: 2,
          queueHeld: true,
          managedHostRecovery: { state: "blocked", blocker: "repeated-failure" },
        },
      ],
      messages: [{ id: "message", text: "Retry after failure" }],
      providerThreads: [],
      providerTurns: [],
      providerSessions: [],
    } as never);
    expect(reconciledFailureHold.canSendNow).toBe(true);
    expect(reconciledFailureHold.canResumeQueue).toBe(true);
    expect(reconciledFailureHold.queueActionBlockedRecovery).toBeNull();
  });

  it("keeps ordinary held queues unchanged when gate-closed and explains managed-host holds with server provenance", () => {
    const ordinaryCompletedProjection = {
      thread: { id: "thread", providerInstanceId: "codex", activeProviderThreadId: null },
      runs: [
        { id: "original", providerInstanceId: "codex", status: "completed", ordinal: 1 },
        {
          id: "queued",
          providerInstanceId: "codex",
          status: "queued",
          userMessageId: "message",
          ordinal: 2,
          queueHeld: true,
        },
      ],
      messages: [{ id: "message", text: "Later" }],
      providerThreads: [],
      providerTurns: [],
      providerSessions: [],
    } as never;
    const ordinaryCompletedHold = deriveThreadQueueWorkflowState(ordinaryCompletedProjection);
    expect(presentHeldThreadQueue(ordinaryCompletedHold)).toBeNull();
    // Even if another Pi Durable instance has a Stop hold, an unrelated Codex thread stays untouched.
    const stoppedPiHost = {
      phase: "stopped",
      activeCount: 0,
      parkedCount: 0,
      queueHeld: true,
    } as const;
    const providersWithStoppedPi = [
      { instanceId: "codex" as never },
      { instanceId: "piDurable" as never, managedHost: stoppedPiHost },
    ];
    expect(findHeldManagedHost(ordinaryCompletedProjection, providersWithStoppedPi)).toBeNull();
    expect(
      presentHeldThreadQueue(
        ordinaryCompletedHold,
        undefined,
        findHeldManagedHost(ordinaryCompletedProjection, providersWithStoppedPi),
      ),
    ).toBeNull();

    const ordinaryFailedHold = deriveThreadQueueWorkflowState({
      thread: { id: "thread", providerInstanceId: "codex", activeProviderThreadId: null },
      runs: [
        { id: "original", providerInstanceId: "codex", status: "failed", ordinal: 1 },
        {
          id: "queued",
          providerInstanceId: "codex",
          status: "queued",
          userMessageId: "message",
          ordinal: 2,
          queueHeld: true,
        },
      ],
      messages: [{ id: "message", text: "Later" }],
      providerThreads: [],
      providerTurns: [],
      providerSessions: [],
    } as never);
    expect(presentHeldThreadQueue(ordinaryFailedHold)).toBeNull();

    // Gate-closed Codex fresh-context follow-up while starting keeps thread-level steering visibility
    // and no managed-host queue copy; an archived held queue keeps Resume queue available at rest.
    const ordinaryStartingFreshHold = deriveThreadQueueWorkflowState({
      thread: { id: "thread", providerInstanceId: "codex", activeProviderThreadId: null },
      runs: [
        { id: "starting-codex", providerInstanceId: "codex", status: "starting", ordinal: 1 },
        {
          id: "fresh-codex",
          providerInstanceId: "codex",
          status: "queued",
          userMessageId: "message",
          ordinal: 2,
          queueHeld: true,
          freshContext: true,
        },
      ],
      messages: [{ id: "message", text: "Fresh context" }],
      providerThreads: [],
      providerTurns: [],
      providerSessions: [],
    } as never);
    expect(ordinaryStartingFreshHold.canPromoteToSteer).toBe(true);
    expect(ordinaryStartingFreshHold.canSendNow).toBe(false);
    expect(ordinaryStartingFreshHold.queueActionBlockedRecovery).toBeNull();
    expect(presentHeldThreadQueue(ordinaryStartingFreshHold)).toBeNull();

    const ordinaryArchivedHold = deriveThreadQueueWorkflowState({
      thread: {
        id: "thread",
        providerInstanceId: "codex",
        activeProviderThreadId: null,
        archivedAt: "2026-06-20T00:00:00.000Z",
      },
      runs: [
        {
          id: "archived-codex-held",
          providerInstanceId: "codex",
          status: "queued",
          userMessageId: "message",
          ordinal: 2,
          queueHeld: true,
        },
      ],
      messages: [{ id: "message", text: "Held before archive" }],
      providerThreads: [],
      providerTurns: [],
      providerSessions: [],
    } as never);
    expect(ordinaryArchivedHold.isHeld).toBe(true);
    expect(ordinaryArchivedHold.canResumeQueue).toBe(true);
    expect(ordinaryArchivedHold.canSendNow).toBe(false);
    expect(ordinaryArchivedHold.queueActionBlockedRecovery).toBeNull();
    expect(presentHeldThreadQueue(ordinaryArchivedHold)).toBeNull();

    const piStopProjection = {
      thread: { id: "thread", providerInstanceId: "piDurable", activeProviderThreadId: null },
      runs: [
        { id: "original", providerInstanceId: "piDurable", status: "interrupted", ordinal: 1 },
        {
          id: "queued",
          providerInstanceId: "piDurable",
          status: "queued",
          userMessageId: "message",
          ordinal: 2,
          queueHeld: true,
        },
      ],
      messages: [{ id: "message", text: "Later" }],
      providerThreads: [],
      providerTurns: [],
      providerSessions: [],
    } as never;
    const piStopHold = deriveThreadQueueWorkflowState(piStopProjection);
    expect(presentHeldThreadQueue(piStopHold)).toBeNull();
    const matchedStopHost = findHeldManagedHost(piStopProjection, providersWithStoppedPi);
    expect(matchedStopHost).toEqual(stoppedPiHost);
    expect(presentHeldThreadQueue(piStopHold, undefined, matchedStopHost)).toEqual({
      reason: "Queue held after Stop",
      release: "Use Resume, Send now, or send a new message to release the queue.",
    });

    const unresolvedStopHost = {
      phase: "recovery-required",
      activeCount: 0,
      parkedCount: 0,
      queueHeld: true,
      countsKnown: false,
      recovery: { state: "recovering", blocker: "linux-teardown-unverified" },
    } as const;
    const unresolvedWithEpoch = {
      ...unresolvedStopHost,
      epoch: "11111111-1111-4111-8111-111111111111",
    } as const;
    const unresolvedHostWorkflow = deriveThreadQueueWorkflowState(
      piStopProjection,
      undefined,
      unresolvedStopHost,
    );
    expect(unresolvedHostWorkflow.canResumeQueue).toBe(false);
    expect(unresolvedHostWorkflow.canSendNow).toBe(false);
    expect(unresolvedHostWorkflow.canPromoteToSteer).toBe(false);
    expect(unresolvedHostWorkflow.queueActionBlockedRecovery).toEqual(unresolvedStopHost.recovery);
    expect(presentHeldThreadQueue(unresolvedHostWorkflow, undefined, unresolvedStopHost)).toEqual({
      reason: "Work is held until the previous Linux host's processes are confirmed stopped.",
      release: "Queued messages stay held until recovery finishes.",
    });
    expect(
      presentHeldThreadQueue(
        deriveThreadQueueWorkflowState(piStopProjection, undefined, unresolvedWithEpoch),
        undefined,
        unresolvedWithEpoch,
      ),
    ).toEqual({
      reason: "Work is held until the previous Linux host's processes are confirmed stopped.",
      release: "Queued messages stay held until recovery finishes.",
    });

    // Applicable unresolved host evidence takes precedence over a stale reconciled-failure row
    // and blocks release controls in lockstep with the wait copy.
    const staleRepeatedFailureProjection = {
      thread: { id: "thread", providerInstanceId: "piDurable", activeProviderThreadId: null },
      runs: [
        { id: "original", providerInstanceId: "piDurable", status: "failed", ordinal: 1 },
        {
          id: "queued",
          providerInstanceId: "piDurable",
          status: "queued",
          userMessageId: "message",
          ordinal: 2,
          queueHeld: true,
          managedHostRecovery: { state: "blocked", blocker: "repeated-failure" },
        },
      ],
      messages: [{ id: "message", text: "Later" }],
      providerThreads: [],
      providerTurns: [],
      providerSessions: [],
    } as never;
    const staleHostBlockedWorkflow = deriveThreadQueueWorkflowState(
      staleRepeatedFailureProjection,
      undefined,
      unresolvedStopHost,
    );
    expect(staleHostBlockedWorkflow.canResumeQueue).toBe(false);
    expect(staleHostBlockedWorkflow.canSendNow).toBe(false);
    expect(staleHostBlockedWorkflow.canPromoteToSteer).toBe(false);
    expect(presentHeldThreadQueue(staleHostBlockedWorkflow, undefined, unresolvedStopHost)).toEqual(
      {
        reason: "Work is held until the previous Linux host's processes are confirmed stopped.",
        release: "Queued messages stay held until recovery finishes.",
      },
    );
    expect(
      presentHeldThreadQueue(
        deriveThreadQueueWorkflowState(staleRepeatedFailureProjection),
        undefined,
        unresolvedStopHost,
      ),
    ).toEqual({
      reason: "Work is held until the previous Linux host's processes are confirmed stopped.",
      release: "Queued messages stay held until recovery finishes.",
    });

    // Conservative host applicability: a held Codex row on a thread whose default/prior provider
    // is Pi Durable does not inherit Pi Durable's host hold.
    const switchedToCodexProjection = {
      thread: { id: "thread", providerInstanceId: "piDurable", activeProviderThreadId: null },
      runs: [
        { id: "prior-pi", providerInstanceId: "piDurable", status: "interrupted", ordinal: 1 },
        {
          id: "queued-codex",
          providerInstanceId: "codex",
          status: "queued",
          userMessageId: "message",
          ordinal: 2,
          queueHeld: true,
        },
      ],
      messages: [{ id: "message", text: "Codex follow up" }],
      providerThreads: [],
      providerTurns: [],
      providerSessions: [],
    } as never;
    expect(
      findHeldManagedHost(switchedToCodexProjection, [
        { instanceId: "codex" as never },
        { instanceId: "piDurable" as never, managedHost: unresolvedStopHost },
      ]),
    ).toBeNull();

    const repeatedFailureHold = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: null },
      runs: [
        { id: "original", status: "failed", ordinal: 1 },
        {
          id: "queued",
          status: "queued",
          userMessageId: "message",
          ordinal: 2,
          queueHeld: true,
          managedHostRecovery: { state: "blocked", blocker: "repeated-failure" },
        },
      ],
      messages: [{ id: "message", text: "Later" }],
      providerThreads: [],
      providerTurns: [],
      providerSessions: [],
    } as never);
    expect(presentHeldThreadQueue(repeatedFailureHold)).toEqual({
      reason: "Queue held after repeated failure",
      release: "Use Resume, Send now, or send a new message to release the queue.",
    });

    const blockedHold = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: null },
      runs: [
        {
          id: "original",
          status: "interrupted",
          ordinal: 1,
          managedHostRecovery: {
            state: "blocked",
            blocker: "credential-unavailable",
            retryable: true,
          },
        },
        { id: "queued", status: "queued", userMessageId: "message", ordinal: 2, queueHeld: true },
      ],
      messages: [{ id: "message", text: "Later" }],
      providerThreads: [],
      providerTurns: [],
      providerSessions: [],
    } as never);
    expect(presentHeldThreadQueue(blockedHold)).toEqual({
      reason: "The saved secret reference did not return a usable API key.",
      release: "Queued messages stay held until recovery is resolved.",
    });

    const reconnectingHold = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: null },
      runs: [
        {
          id: "original",
          status: "running",
          ordinal: 1,
          managedHostRecovery: { state: "reconnecting" },
        },
        { id: "queued", status: "queued", userMessageId: "message", ordinal: 2, queueHeld: true },
      ],
      messages: [{ id: "message", text: "Later" }],
      providerThreads: [],
      providerTurns: [],
      providerSessions: [],
    } as never);
    expect(presentHeldThreadQueue(reconnectingHold)).toEqual({
      reason: "Reconnecting to the agent",
      release: "Queued messages stay held until recovery finishes.",
    });

    expect(
      presentHeldThreadQueue(
        deriveThreadQueueWorkflowState({
          thread: { id: "thread", activeProviderThreadId: null },
          runs: [{ id: "queued", status: "queued", userMessageId: "message", ordinal: 1 }],
          messages: [{ id: "message", text: "Later" }],
          providerThreads: [],
          providerTurns: [],
          providerSessions: [],
        } as never),
      ),
    ).toBeNull();
  });
});
