import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { RpcClientError } from "effect/rpc";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetNativeChildWorkInput,
  PeerLinkThreadReadError,
  ProviderDriverKind,
  RunId,
  SubscribeThreadTasksInputV1,
  ThreadId,
  ThreadTaskKey,
  ThreadTaskRequestId,
  ThreadTaskStopPageV1,
  ThreadTasksError,
  ThreadTasksFrameV1,
  WS_METHODS,
  type ApplyThreadTaskActionResultV1,
  type AuthSessionState,
  type ServerConfig,
  type ThreadTasksRowV1,
} from "@t3tools/contracts";
import { TEAM_HOST_PERMISSIONS, TeamHostEnrollmentId } from "@t3tools/contracts/teamHostAccess";
import {
  BearerConnectionTarget,
  RelayConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  type PreparedConnection,
} from "../connection/model.ts";
import { teamHostPrepared, teamHostTarget } from "../connection/teamHostTestFixtures.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { executeAtomQuery, runAtomCommand } from "./runtime.ts";
import {
  canPageThreadTaskReceipts,
  canonicalThreadTaskTargets,
  classifyThreadTaskActionError,
  classifyThreadTaskStopSummary,
  createThreadTaskPendingStore,
  createThreadTasksEnvironmentAtoms,
  executeThreadTaskAction,
  findThreadTaskRowForForceStop,
  findThreadTaskRowForSubagent,
  flattenThreadTaskRows,
  hasThreadTasksReadAccess,
  initialThreadTasksState,
  nativeChildInspectionTaskId,
  receiptNeedsTargetDetail,
  reduceThreadTasks,
  reduceThreadTasksFixture,
  resolveExactForceStopTaskAction,
  resolveExactSubagentTaskAction,
  resolveLatestThreadTaskReceipt,
  resolveThreadTaskFeedbackReceipt,
  resolveThreadTaskReceiptOutcome,
  resolveThreadTaskRetryAction,
  selectThreadTaskAction,
  selectThreadTaskReceiptTargetOutcome,
  selectThreadTaskTargetPage,
  selectThreadTasks,
  selectVisibleThreadTaskLocators,
  subagentTaskTargetSubtype,
  threadTaskRowPendingKey,
  threadTasksReadAuthorityKey,
  threadTaskSelectionPendingKey,
  threadTaskStopAllPendingKey,
  type ThreadTasksAccessSnapshot,
  type ThreadTasksSocketSessionState,
  type ThreadTasksState,
} from "./threadTasks.ts";
import {
  threadTasksFixtureKeys as keys,
  threadTasksFixtures as fixtures,
  threadTaskStopReceiptFixtures,
} from "./threadTasks.test-fixtures.ts";

const encodeFrame = Schema.encodeSync(ThreadTasksFrameV1);
const decodeFrame = Schema.decodeSync(ThreadTasksFrameV1);
const decodeUnknownFrame = Schema.decodeUnknownSync(ThreadTasksFrameV1);
const encodePage = Schema.encodeSync(ThreadTaskStopPageV1);
const decodePage = Schema.decodeSync(ThreadTaskStopPageV1);
const decodeSubscription = Schema.decodeSync(SubscribeThreadTasksInputV1);
const decodeNativeChildWorkInput = Schema.decodeSync(OrchestrationV2GetNativeChildWorkInput);
const local = fixtures.local;

const open = (fixture = local, connectionId = "first") =>
  reduceThreadTasks(initialThreadTasksState, {
    kind: "connect",
    connectionId,
    owner: fixture.owner,
    mode: fixture.mode,
  });

const frame = (
  state: ReturnType<typeof reduceThreadTasks>,
  value: ThreadTasksFrameV1,
  connectionId = "first",
) => reduceThreadTasks(state, { kind: "frame", frame: value, connectionId });

const read = (fixture = local) =>
  fixture.frames.reduce(
    (state, value) => frame(state, decodeFrame(encodeFrame(value))),
    open(fixture),
  );

describe("Thread Tasks cuts", () => {
  it("uses a complete cut and joins only the matching owner and collection", () => {
    const partial = local.frames.slice(0, -1).reduce((state, value) => frame(state, value), open());
    expect(selectThreadTasks(partial)).toMatchObject({ status: "receiving", rowCount: 0 });
    expect(selectThreadTaskAction(partial, keys.held)).toBeNull();
    const state = read();
    const view = selectThreadTasks(state);
    expect(view.status).toBe("ready");
    expect(view.childrenByParent.get(keys.run)?.map((row) => row.key)).toEqual([keys.blocking]);
    expect(view.childrenByParent.get(keys.child)?.map((row) => row.key)).toEqual([keys.delegate]);
    expect(view.rows.map((row) => row.key)).toContain(keys.unrelatedRequest);
    expect(view.sources.get(keys.child)?.availability).toBe("offline");
    expect(view.rows.find((row) => row.key === keys.child)?.kind).toBe("child");
    expect(view.receipts.size).toBe(2);
    expect(selectThreadTaskAction(state, keys.held)?.selection).toMatchObject({
      action: "removeQueued",
    });
    expect(selectThreadTaskAction(state, keys.unknown)).toBeNull();
    const nativeChild = view.rows.find((row) => row.key === keys.nativeChild);
    const ompNativeChild = view.rows.find((row) => row.key === keys.ompNativeChild);
    expect(nativeChild?.kind === "native" && "disposesNestedWork" in nativeChild).toBe(false);
    expect(ompNativeChild?.kind === "native" ? ompNativeChild.disposesNestedWork : undefined).toBe(
      true,
    );
  });

  it("matches delivery order while preserving the relative order of moved and held messages", () => {
    const view = selectThreadTasks(read());
    expect(view.rows.filter((row) => row.kind === "queue").map((row) => row.key)).toEqual([
      keys.earlyWake,
      keys.held,
      keys.human,
      keys.lateWake,
    ]);
    expect(view.stopAll?.queuePolicy).toBe("hold");
  });

  it("publishes removals and receipt updates together and reuses equal row references", () => {
    const ready = read();
    const previous = selectThreadTasks(ready);
    const row = previous.rows.find((item) => item.key === keys.run)!;
    const receipt = [...previous.receipts.values()][0]!;
    const { version, epoch, revision } = local.frames[0]!;
    const header = { version, epoch, revision: revision + 1 };
    const patch = frame(ready, {
      ...header,
      kind: "patch",
      baseRevision: revision,
      index: 0,
      removes: [{ kind: "row", key: keys.child }],
      upserts: [
        { kind: "row", row: { ...row } },
        { kind: "receipt", receipt: { ...receipt, revision: receipt.revision + 1 } },
      ],
    });
    expect(selectThreadTasks(patch).stale).toBe(true);
    expect(selectThreadTasks(patch).receipts.get(receipt.operationId)).toBe(receipt);
    expect(selectThreadTaskAction(patch, keys.held)).toBeNull();
    const complete = frame(patch, {
      ...header,
      kind: "ready",
      finalChunkIndex: 0,
      totalCount: previous.rowCount - 1,
    });
    const result = selectThreadTasks(complete);
    expect(result.rows.map((item) => item.key)).not.toContain(keys.child);
    expect(result.sources.has(keys.child)).toBe(true);
    expect(result.rows.find((item) => item.key === keys.run)).toBe(row);
    expect(result.receipts.get(receipt.operationId)?.revision).toBe(receipt.revision + 1);
  });

  it("suspends retained controls during reconnect and ignores callbacks from the old connection", () => {
    const before = read();
    const reconnect = reduceThreadTasks(before, {
      kind: "connect",
      owner: local.owner,
      mode: "direct",
      connectionId: "second",
      retainCut: true,
    });
    expect(selectThreadTasks(reconnect).stale).toBe(true);
    expect(selectThreadTasks(reconnect).rowCount).toBe(selectThreadTasks(before).rowCount);
    expect(selectThreadTaskAction(reconnect, keys.held)).toBeNull();
    expect(frame(reconnect, local.frames.at(-1)!)).toBe(reconnect);
    const idle = fixtures.idle.frames.reduce(
      (state, value) => frame(state, value, "second"),
      reconnect,
    );
    expect(selectThreadTasks(idle)).toMatchObject({
      status: "ready",
      rowCount: 0,
      complete: true,
      stale: false,
    });
  });

  it.each(["chunk gap", "wrong total", "wrong base", "auth loss", "different owner"] as const)(
    "does not leave a usable action after %s",
    (failure) => {
      const before = read();
      const { version, epoch, revision } = local.frames[0]!;
      let state = before;
      if (failure === "auth loss") {
        state = reduceThreadTasks(before, {
          kind: "unavailable",
          connectionId: "first",
          reason: "permission_denied",
        });
      } else if (failure === "different owner") {
        state = reduceThreadTasks(before, {
          kind: "connect",
          connectionId: "second",
          owner: fixtures.linked.owner,
          mode: "direct",
          retainCut: true,
        });
      } else {
        const patch = {
          version,
          epoch,
          kind: "patch",
          revision: revision + 1,
          baseRevision: revision,
          index: 0,
          upserts: [],
          removes: [],
        } as const;
        state = frame(
          before,
          failure === "chunk gap"
            ? { ...patch, index: 1 }
            : failure === "wrong base"
              ? { ...patch, baseRevision: revision - 1 }
              : patch,
        );
        if (failure === "wrong total")
          state = frame(state, {
            version,
            epoch,
            kind: "ready",
            revision: revision + 1,
            finalChunkIndex: 0,
            totalCount: 0,
          });
        expect(selectThreadTasks(state).status).toBe("unavailable");
        expect(selectThreadTasks(state).complete).toBe(false);
      }
      expect(selectThreadTaskAction(state, keys.held)).toBeNull();
      expect(selectThreadTasks(state).stopAll).toBeNull();
      if (failure === "auth loss" || failure === "different owner") {
        expect(selectThreadTasks(state).rowCount).toBe(0);
      }
    },
  );

  it("keeps linked, Team Host and targeted fixture capabilities separate", () => {
    expect(selectThreadTaskAction(read(fixtures.linked), keys.held)).toBeNull();
    expect(selectThreadTasks(read(fixtures.linked)).complete).toBe(false);
    const team = selectThreadTasks(read(fixtures.teamHost));
    expect(team.rows.some((row) => row.kind === "schedule")).toBe(false);
    expect(team.stopAll?.queuePolicy).toBe("hold");
    expect(team.complete).toBe(false);
    const targeted = read(fixtures.targeted);
    expect(selectThreadTaskAction(targeted, keys.held)).not.toBeNull();
    expect(selectThreadTaskAction(targeted, keys.nativeChild)).toBeNull();
    const target = decodeSubscription({
      threadId: fixtures.targeted.owner.threadId,
      targets: [{ kind: "subagent", taskId: "native-child" }],
    });
    const nonOmp = selectThreadTasks(targeted).rows.find((row) => row.key === keys.nativeChild);
    expect(nonOmp).toMatchObject({
      subagent: target.targets?.[0],
      control: { kind: "readOnly", reason: "provider_unsupported" },
    });
    expect(nonOmp).not.toHaveProperty("navigation");
    expect(selectThreadTasks(targeted).stopAll).toBeNull();
  });

  it.each([
    { audience: "ordinary direct", fixture: local },
    { audience: "Team Host trusted operator", fixture: fixtures.teamHost },
  ])("offers a read-only OMP inspection for $audience without an exact Stop", ({ fixture }) => {
    const state = read(fixture);
    const child = selectThreadTasks(state).rows.find(
      (row) =>
        row.kind === "native" &&
        row.control.kind === "readOnly" &&
        row.navigation?.kind === "subagent",
    );
    const navigation = child?.navigation;
    const input = decodeNativeChildWorkInput({
      threadId: fixture.owner.threadId,
      ...(navigation?.kind === "subagent" ? { subagentId: navigation.taskId } : {}),
    });
    expect(input).toEqual({ threadId: "thread", subagentId: "omp-read-only-child" });
    expect(selectThreadTaskAction(state, child!.key)).toBeNull();
    expect(selectThreadTaskAction(state, keys.ompNativeChild)?.selection.action).toBe(
      "stopNativeChild",
    );
  });

  it.each([
    { audience: "linked", fixture: fixtures.linked },
    { audience: "Team Host viewer", fixture: fixtures.teamHostViewer },
  ])("keeps OMP child identity without an unsupported inspection for $audience", ({ fixture }) => {
    const rows = selectThreadTasks(read(fixture)).rows;
    expect(rows.some((row) => row.navigation?.kind === "subagent")).toBe(false);
    expect(rows).toContainEqual(
      expect.objectContaining({
        kind: "native",
        subagent: { kind: "subagent", taskId: "omp-read-only-child" },
        control: { kind: "readOnly", reason: "read_only" },
      }),
    );
  });

  it("retains stale and unsupported typed outcomes after their inventory rows are gone", () => {
    const receiptPage = decodePage(encodePage(threadTaskStopReceiptFixtures.targets));
    expect(receiptPage.kind).toBe("targets");
    if (receiptPage.kind !== "targets") return;
    expect(receiptPage.targets.map(({ outcome }) => outcome)).toEqual([
      { state: "refused", reason: "stale_generation" },
      { state: "unsupported", reason: "provider_unsupported" },
    ]);
  });

  it("correlates subagents and force-stop targets without guessing across runs", () => {
    const localView = selectThreadTasks(reduceThreadTasksFixture(local));
    expect(findThreadTaskRowForSubagent(localView, NodeId.make("native-child"))?.key).toBe(
      keys.nativeChild,
    );
    expect(findThreadTaskRowForSubagent(localView, NodeId.make("omp-read-only-child"))?.key).toBe(
      keys.ompReadOnlyNativeChild,
    );
    expect(findThreadTaskRowForSubagent(localView, NodeId.make("omp-native-child"))?.key).toBe(
      keys.ompNativeChild,
    );
    expect(findThreadTaskRowForSubagent(localView, NodeId.make("missing"))).toBeNull();

    const forceRow = (run: string, keyValue: string) => ({
      key: keyValue,
      kind: "run" as const,
      status: "unresponsive" as const,
      control: {
        kind: "row" as const,
        action: "forceStop" as const,
        locator: { kind: "run" as const, runId: RunId.make(run) },
        expectedGeneration: keyValue,
      },
    });
    const k1 = "1".repeat(64);
    const k2 = "2".repeat(64);
    const singleForceView = {
      rows: [forceRow("run-a", k1)],
      childrenByParent: new Map(),
    };
    expect(findThreadTaskRowForForceStop(singleForceView, RunId.make("run-a"))?.key).toBe(k1);
    expect(findThreadTaskRowForForceStop(singleForceView, RunId.make("run-b"))).toBeNull();
    expect(findThreadTaskRowForForceStop(singleForceView, undefined)).toBeNull();

    const ambiguousForceView = {
      rows: [forceRow("run-a", k1), forceRow("run-b", k2)],
      childrenByParent: new Map(),
    };
    expect(findThreadTaskRowForForceStop(ambiguousForceView, RunId.make("run-b"))?.key).toBe(k2);
    expect(findThreadTaskRowForForceStop(ambiguousForceView, undefined)).toBeNull();
  });

  it("enforces same-observation generation, ownership, and subtype on exact retained Stops", () => {
    const envId = EnvironmentId.make("local-owner");
    const otherEnvId = EnvironmentId.make("other-owner");
    const threadId = ThreadId.make("thread");
    const taskId = NodeId.make("reused-node");
    const genA = "a".repeat(64);
    const genB = "b".repeat(64);
    const makeReadyState = (
      rows: ReadonlyArray<ThreadTasksRowV1>,
      owner = { environmentId: envId, threadId },
    ) =>
      reduceThreadTasksFixture({
        owner,
        mode: "targeted",
        frames: [
          {
            version: 1,
            epoch: "a3b295b8-ed9c-4fda-a43d-dd447a8665d0",
            revision: 1,
            kind: "reset",
            ownerAvailability: "complete",
            totalCount: rows.length,
          },
          {
            version: 1,
            epoch: "a3b295b8-ed9c-4fda-a43d-dd447a8665d0",
            revision: 1,
            kind: "rows",
            index: 0,
            entries: rows.map((row) => ({ kind: "row" as const, row })),
          },
          {
            version: 1,
            epoch: "a3b295b8-ed9c-4fda-a43d-dd447a8665d0",
            revision: 1,
            kind: "ready",
            totalCount: rows.length,
            finalChunkIndex: 0,
          },
        ],
      });

    const nativeSubagentRow = (generation: string): ThreadTasksRowV1 => ({
      key: "1".repeat(64),
      kind: "native",
      work: "subagent",
      status: "running",
      subagent: { kind: "subagent", taskId },
      control: {
        kind: "row",
        action: "stopNativeChild",
        locator: { kind: "subagent", taskId },
        expectedGeneration: generation,
      },
    });
    const workflowRow = (generation: string): ThreadTasksRowV1 => ({
      key: "2".repeat(64),
      kind: "native",
      work: "workflow",
      status: "running",
      subagent: { kind: "subagent", taskId },
      control: {
        kind: "row",
        action: "stopWorkflow",
        locator: { kind: "subagent", taskId },
        expectedGeneration: generation,
      },
    });
    const delegateRow = (
      action:
        | "removeQueuedDelegate"
        | "cancelDelegateStart"
        | "interruptDelegatedTurn"
        | "removeQueuedRemoteDelegate"
        | "cancelRemoteDelegateStart"
        | "interruptRemoteDelegatedTurn",
      generation: string,
    ): ThreadTasksRowV1 => ({
      key: "3".repeat(64),
      kind: "delegate",
      status: "queued",
      subagent: { kind: "subagent", taskId },
      control: {
        kind: "row",
        action,
        locator: { kind: "subagent", taskId },
        expectedGeneration: generation,
      },
    });

    const stateA = makeReadyState([nativeSubagentRow(genA)]);
    const stateB = makeReadyState([nativeSubagentRow(genB)]);

    // Missing generation proof is never allowed.
    expect(
      resolveExactSubagentTaskAction(stateA, {
        environmentId: envId,
        threadId,
        taskId,
        subtype: { kind: "native", work: "subagent" },
        provenGeneration: null,
      }),
    ).toBeNull();

    // Matching generation, ownership, and subtype succeeds.
    expect(
      resolveExactSubagentTaskAction(stateA, {
        environmentId: envId,
        threadId,
        taskId,
        subtype: { kind: "native", work: "subagent" },
        provenGeneration: genA,
      })?.selection.expectedGeneration,
    ).toBe(genA);

    // A-to-B update in BOTH arrival orders is rejected:
    // 1) Tasks updated to B while displayed projection still proves A.
    expect(
      resolveExactSubagentTaskAction(stateB, {
        environmentId: envId,
        threadId,
        taskId,
        subtype: { kind: "native", work: "subagent" },
        provenGeneration: genA,
      }),
    ).toBeNull();
    // 2) Displayed projection updated to B while Tasks still holds A.
    expect(
      resolveExactSubagentTaskAction(stateA, {
        environmentId: envId,
        threadId,
        taskId,
        subtype: { kind: "native", work: "subagent" },
        provenGeneration: genB,
      }),
    ).toBeNull();

    // Ownership mismatch is rejected.
    expect(
      resolveExactSubagentTaskAction(stateA, {
        environmentId: otherEnvId,
        threadId,
        taskId,
        subtype: { kind: "native", work: "subagent" },
        provenGeneration: genA,
      }),
    ).toBeNull();

    // Native subagent vs workflow mismatch is rejected in both directions.
    const wfState = makeReadyState([workflowRow(genA)]);
    expect(
      resolveExactSubagentTaskAction(wfState, {
        environmentId: envId,
        threadId,
        taskId,
        subtype: { kind: "native", work: "subagent" },
        provenGeneration: genA,
      }),
    ).toBeNull();
    expect(
      resolveExactSubagentTaskAction(stateA, {
        environmentId: envId,
        threadId,
        taskId,
        subtype: { kind: "native", work: "workflow" },
        provenGeneration: genA,
      }),
    ).toBeNull();
    expect(
      resolveExactSubagentTaskAction(wfState, {
        environmentId: envId,
        threadId,
        taskId,
        subtype: { kind: "native", work: "workflow" },
        provenGeneration: genA,
      })?.selection.action,
    ).toBe("stopWorkflow");

    // Local vs remote delegate ownership mismatch is rejected in both directions.
    const localDelegateState = makeReadyState([delegateRow("removeQueuedDelegate", genA)]);
    const remoteDelegateState = makeReadyState([delegateRow("removeQueuedRemoteDelegate", genA)]);
    expect(
      resolveExactSubagentTaskAction(localDelegateState, {
        environmentId: envId,
        threadId,
        taskId,
        subtype: { kind: "delegate", ownership: "remote" },
        provenGeneration: genA,
      }),
    ).toBeNull();
    expect(
      resolveExactSubagentTaskAction(remoteDelegateState, {
        environmentId: envId,
        threadId,
        taskId,
        subtype: { kind: "delegate", ownership: "local" },
        provenGeneration: genA,
      }),
    ).toBeNull();
    expect(
      resolveExactSubagentTaskAction(localDelegateState, {
        environmentId: envId,
        threadId,
        taskId,
        subtype: { kind: "delegate", ownership: "local" },
        provenGeneration: genA,
      })?.selection.action,
    ).toBe("removeQueuedDelegate");
    expect(
      resolveExactSubagentTaskAction(remoteDelegateState, {
        environmentId: envId,
        threadId,
        taskId,
        subtype: { kind: "delegate", ownership: "remote" },
        provenGeneration: genA,
      })?.selection.action,
    ).toBe("removeQueuedRemoteDelegate");

    // Force stop requires runId, matching owner, and matching attempt generation.
    const forceState = (generation: string) =>
      makeReadyState([
        {
          key: "4".repeat(64),
          kind: "run",
          status: "unresponsive",
          control: {
            kind: "row",
            action: "forceStop",
            locator: { kind: "run", runId: RunId.make("run-1") },
            expectedGeneration: generation,
          },
        },
      ]);
    expect(
      resolveExactForceStopTaskAction(forceState(genA), {
        environmentId: envId,
        threadId,
        runId: undefined,
        provenGeneration: genA,
      }),
    ).toBeNull();
    expect(
      resolveExactForceStopTaskAction(forceState(genA), {
        environmentId: envId,
        threadId,
        runId: RunId.make("run-1"),
        provenGeneration: null,
      }),
    ).toBeNull();
    // Replaced attempt rejected in both arrival orders.
    expect(
      resolveExactForceStopTaskAction(forceState(genB), {
        environmentId: envId,
        threadId,
        runId: RunId.make("run-1"),
        provenGeneration: genA,
      }),
    ).toBeNull();
    expect(
      resolveExactForceStopTaskAction(forceState(genA), {
        environmentId: envId,
        threadId,
        runId: RunId.make("run-1"),
        provenGeneration: genB,
      }),
    ).toBeNull();
    expect(
      resolveExactForceStopTaskAction(forceState(genA), {
        environmentId: envId,
        threadId,
        runId: RunId.make("run-1"),
        provenGeneration: genA,
      })?.selection.action,
    ).toBe("forceStop");

    // Provider-native runId, terminal status, workflow driver allowlist, and disposesNestedWork.
    for (const driver of ["omlx", "claudeAgent"] as const) {
      expect(
        resolveExactSubagentTaskAction(wfState, {
          environmentId: envId,
          threadId,
          taskId,
          subtype: { kind: "native", work: "workflow" },
          provenGeneration: genA,
          status: "running",
          runId: RunId.make("run-1"),
          driver: ProviderDriverKind.make(driver),
        })?.selection.action,
      ).toBe("stopWorkflow");
    }
    expect(
      resolveExactSubagentTaskAction(wfState, {
        environmentId: envId,
        threadId,
        taskId,
        subtype: { kind: "native", work: "workflow" },
        provenGeneration: genA,
        status: "running",
        runId: RunId.make("run-1"),
        driver: ProviderDriverKind.make("codex"),
      }),
    ).toBeNull();
    expect(
      resolveExactSubagentTaskAction(wfState, {
        environmentId: envId,
        threadId,
        taskId,
        subtype: { kind: "native", work: "workflow" },
        provenGeneration: genA,
        status: "running",
        runId: RunId.make("run-1"),
        driver: undefined,
      }),
    ).toBeNull();
    expect(
      resolveExactSubagentTaskAction(wfState, {
        environmentId: envId,
        threadId,
        taskId,
        subtype: { kind: "native", work: "workflow" },
        provenGeneration: genA,
        status: "running",
        runId: null,
        driver: ProviderDriverKind.make("omlx"),
      }),
    ).toBeNull();
    expect(
      resolveExactSubagentTaskAction(stateA, {
        environmentId: envId,
        threadId,
        taskId,
        subtype: { kind: "native", work: "subagent" },
        provenGeneration: genA,
        status: "running",
        runId: null,
      }),
    ).toBeNull();
    expect(
      resolveExactSubagentTaskAction(stateA, {
        environmentId: envId,
        threadId,
        taskId,
        subtype: { kind: "native", work: "subagent" },
        provenGeneration: genA,
        status: "completed",
        runId: RunId.make("run-1"),
      }),
    ).toBeNull();
    // Delegate ignores null runId.
    expect(
      resolveExactSubagentTaskAction(localDelegateState, {
        environmentId: envId,
        threadId,
        taskId,
        subtype: { kind: "delegate", ownership: "local" },
        provenGeneration: genA,
        status: "pending",
        runId: null,
      })?.selection.action,
    ).toBe("removeQueuedDelegate");
    // disposesNestedWork propagates from matching native child rows.
    const localState = reduceThreadTasksFixture(local);
    const ompGen = (103).toString(16).padStart(64, "0");
    const ompResolved = resolveExactSubagentTaskAction(localState, {
      environmentId: local.owner.environmentId,
      threadId: local.owner.threadId,
      taskId: NodeId.make("omp-native-child"),
      subtype: { kind: "native", work: "subagent" },
      provenGeneration: ompGen,
    });
    expect(ompResolved?.disposesNestedWork).toBe(true);
    expect(
      subagentTaskTargetSubtype({
        origin: "provider_native",
        remoteChild: undefined,
        workflow: undefined,
      }),
    ).toEqual({ kind: "native", work: "subagent" });
    expect(
      subagentTaskTargetSubtype({
        origin: "provider_native",
        remoteChild: undefined,
        workflow: { name: "WF", phases: [], agents: [] },
      }),
    ).toEqual({ kind: "native", work: "workflow" });
    expect(
      subagentTaskTargetSubtype({
        origin: "app_owned",
        remoteChild: undefined,
        workflow: undefined,
      }),
    ).toEqual({ kind: "delegate", ownership: "local" });
    expect(
      subagentTaskTargetSubtype({
        origin: "app_owned",
        remoteChild: {
          environmentId: otherEnvId,
          threadId: ThreadId.make("remote-child"),
          label: "Studio",
        },
        workflow: undefined,
      }),
    ).toEqual({ kind: "delegate", ownership: "remote" });
  });

  it("exposes explicit native inspection targets, flattens nested rows, deduplicates visible locators, and resolves receipt target outcomes", () => {
    const localState = reduceThreadTasksFixture(local);
    expect(nativeChildInspectionTaskId(localState.cut!.rows.get(keys.nativeChild)!)).toBeNull();
    expect(
      nativeChildInspectionTaskId(localState.cut!.rows.get(keys.ompReadOnlyNativeChild)!),
    ).toBe(NodeId.make("omp-read-only-child"));
    expect(nativeChildInspectionTaskId(localState.cut!.rows.get(keys.ompNativeChild)!)).toBe(
      NodeId.make("omp-native-child"),
    );
    for (const readOnlyFixture of [fixtures.linked, fixtures.teamHostViewer]) {
      const state = reduceThreadTasksFixture(readOnlyFixture);
      const row = state.cut!.rows.get(keys.ompReadOnlyNativeChild);
      if (row) expect(nativeChildInspectionTaskId(row)).toBeNull();
    }

    const flat = flattenThreadTaskRows(localState, selectThreadTasks(localState));
    expect(flat.length).toBe(localState.cut!.rows.size);
    expect(flat.some((item) => item.nested)).toBe(true);
    expect(flat.some((item) => !item.nested)).toBe(true);

    // Duplicate visible IDs do not steal slots from the 16-target cap.
    const visibleIds = Array.from({ length: 20 }, (_, i) => NodeId.make(`visible-${i}`));
    const targets = selectVisibleThreadTaskLocators(
      [visibleIds[0]!, visibleIds[0]!, ...visibleIds.slice(1)],
      null,
      (id) => id,
      (id) => ({ kind: "subagent", taskId: id }),
    );
    expect(targets).toHaveLength(16);
    expect(targets).toContainEqual({ kind: "subagent", taskId: visibleIds[15] });

    const baseReceipt = threadTaskStopReceiptFixtures.history.receipts[0];
    expect(
      receiptNeedsTargetDetail({
        ...baseReceipt,
        totals: {
          accepted: 0,
          outstanding: 0,
          confirmed: 1,
          ended: 0,
          refused: 0,
          unsupported: 0,
          failed: 0,
        },
      }),
    ).toBe(false);
    expect(
      receiptNeedsTargetDetail({
        ...baseReceipt,
        totals: {
          accepted: 0,
          outstanding: 0,
          confirmed: 0,
          ended: 0,
          refused: 1,
          unsupported: 0,
          failed: 0,
        },
      }),
    ).toBe(true);

    const exactOutcome = selectThreadTaskReceiptTargetOutcome({
      targets: [
        {
          ordinal: 0,
          rowKey: "1".repeat(64),
          action: "stopNativeChild",
          expectedGeneration: "a".repeat(64),
          outcome: { state: "refused", reason: "stale_generation" },
        },
        {
          ordinal: 1,
          rowKey: "2".repeat(64),
          action: "stopNativeChild",
          expectedGeneration: "b".repeat(64),
          outcome: { state: "confirmed", disposition: "disposed" },
        },
      ],
      selection: {
        kind: "row",
        action: "stopNativeChild",
        locator: { kind: "subagent", taskId: NodeId.make("omp-native-child") },
        expectedGeneration: "a".repeat(64),
      },
    });
    expect(exactOutcome).toEqual({ state: "refused", reason: "stale_generation" });
    expect(
      selectThreadTaskReceiptTargetOutcome({
        targets: [
          {
            ordinal: 0,
            rowKey: "1".repeat(64),
            action: "forceStop",
            expectedGeneration: "c".repeat(64),
            outcome: { state: "ended" },
          },
        ],
      }),
    ).toEqual({ state: "ended" });
  });

  it("scopes pending, feedback, and replay state per registry, destination, thread, generation, and action", async () => {
    const registry = AtomRegistry.make();
    const otherRegistry = AtomRegistry.make();
    const store = createThreadTaskPendingStore();
    const envA = EnvironmentId.make("env:a");
    const envB = EnvironmentId.make("env:b");
    const threadA = ThreadId.make("thread:a");
    const threadB = ThreadId.make("thread:b");
    const gen1 = "a".repeat(64);
    const gen2 = "b".repeat(64);
    const selection1 = {
      kind: "row" as const,
      locator: { kind: "subagent" as const, taskId: NodeId.make("omp-native-child") },
      action: "stopNativeChild" as const,
      expectedGeneration: gen1,
    };
    const key1 = threadTaskSelectionPendingKey(envA, threadA, selection1);
    expect(key1).toBe(
      threadTaskRowPendingKey(envA, threadA, {
        action: "stopNativeChild",
        expectedGeneration: gen1,
      }),
    );
    const otherThreadKey = threadTaskRowPendingKey(envA, threadB, {
      action: "stopNativeChild",
      expectedGeneration: gen1,
    });
    const replacementKey = threadTaskRowPendingKey(envA, threadA, {
      action: "stopNativeChild",
      expectedGeneration: gen2,
    });
    const otherEnvKey = threadTaskRowPendingKey(envB, threadA, {
      action: "stopNativeChild",
      expectedGeneration: gen1,
    });
    const stopAllKey = threadTaskSelectionPendingKey(envA, threadA, {
      kind: "all",
      actionSetStamp: gen1,
    });
    expect(stopAllKey).toBe(threadTaskStopAllPendingKey(envA, threadA, gen1));

    try {
      const ticket1 = store.begin(registry, key1)!;
      expect(ticket1).not.toBeNull();
      expect(registry.get(store.isPendingAtom(key1))).toBe(true);
      expect(registry.get(store.isPendingAtom(otherThreadKey))).toBe(false);
      expect(registry.get(store.isPendingAtom(replacementKey))).toBe(false);
      expect(registry.get(store.isPendingAtom(otherEnvKey))).toBe(false);
      expect(registry.get(store.isPendingAtom(stopAllKey))).toBe(false);
      // Independent client registries never leak pending or feedback state.
      expect(otherRegistry.get(store.isPendingAtom(key1))).toBe(false);

      const receipt = {
        operationId: ThreadTaskRequestId.make("94b1a75a-b872-4f90-ad16-88773835ae6e"),
        revision: 1,
        selectionKind: "row" as const,
        settled: true,
        requestedAt: DateTime.makeUnsafe("2026-01-01T10:00:00Z"),
        totals: {
          accepted: 0,
          outstanding: 0,
          confirmed: 0,
          ended: 0,
          refused: 1,
          unsupported: 0,
          failed: 0,
        },
      };
      expect(store.finish(registry, ticket1, { kind: "receipt", receipt })).toBe(true);
      expect(registry.get(store.isPendingAtom(key1))).toBe(false);
      expect(registry.get(store.feedbackAtom(key1))).toEqual({
        kind: "receipt",
        receipt,
        authorityKey: null,
      });
      expect(registry.get(store.feedbackAtom(otherThreadKey))).toBeNull();
      expect(registry.get(store.feedbackAtom(replacementKey))).toBeNull();
      expect(otherRegistry.get(store.feedbackAtom(key1))).toBeNull();
      expect(classifyThreadTaskStopSummary(receipt)).toBe("refused");

      // clearEnvironment only clears matching environmentId even when IDs contain colons.
      const otherEnvTicket = store.begin(registry, otherEnvKey)!;
      store.finish(registry, otherEnvTicket, { kind: "receipt", receipt });
      store.clearEnvironment(registry, envA);
      expect(registry.get(store.feedbackAtom(key1))).toBeNull();
      expect(registry.get(store.feedbackAtom(otherEnvKey))).toEqual({
        kind: "receipt",
        receipt,
        authorityKey: null,
      });

      // Error classification distinguishes lost transport replies from definite server rejections.
      expect(
        classifyThreadTaskActionError(
          new EnvironmentRpcUnavailableError({ environmentId: envA, message: "Lost socket" }),
        ),
      ).toEqual({ kind: "ambiguous", reason: "unavailable" });
      expect(
        classifyThreadTaskActionError(
          new ConnectionTransientError({ reason: "network", detail: "Lost network" }),
        ),
      ).toEqual({ kind: "ambiguous", reason: "unavailable" });
      expect(
        classifyThreadTaskActionError(
          new EnvironmentAuthorizationError({
            message: "Denied",
            requiredScope: AuthOrchestrationOperateScope,
          }),
        ),
      ).toEqual({ kind: "definite", reason: "permission_denied", retryable: false });
      expect(
        classifyThreadTaskActionError(
          new ConnectionBlockedError({ reason: "authentication", detail: "Auth required" }),
        ),
      ).toEqual({ kind: "definite", reason: "authentication", retryable: false });
      expect(
        classifyThreadTaskActionError(
          new PeerLinkThreadReadError({
            reason: "expired",
            label: "Studio",
            message: "Link expired",
          }),
        ),
      ).toEqual({ kind: "definite", reason: "expired", retryable: false });

      // executeThreadTaskAction deduplicates while pending, replays lost replies with the same
      // requestId, reconciles receipts from a cut, and mints new IDs for definite or fresh retries.
      let seq = 0;
      const nextId = () =>
        ThreadTaskRequestId.make(`00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`);
      const sentIds: string[] = [];
      const accessSnapshotAtom = Atom.make<ThreadTasksAccessSnapshot>({
        kind: "ready",
        routeKey: "fixture",
        grantKey: "fixture-grants",
        accessKey: "fixture-session",
        actionsSupported: true,
        socket: {} as RpcSession,
      });
      const authority = { accessSnapshotAtom, expectedAccessKey: "fixture-session" };
      let releaseFirst!: (value: { readonly _tag: "Failure"; readonly error: unknown }) => void;
      const firstRun = executeThreadTaskAction({
        registry,
        pendingStore: store,
        ...authority,
        environmentId: envA,
        threadId: threadA,
        selection: selection1,
        createRequestId: nextId,
        run: (payload) => {
          sentIds.push(payload.requestId);
          return new Promise((resolve) => {
            releaseFirst = resolve;
          });
        },
      });
      // Concurrent duplicate on same (registry, env, thread, selection) is skipped.
      expect(
        await executeThreadTaskAction({
          registry,
          pendingStore: store,
          ...authority,
          environmentId: envA,
          threadId: threadA,
          selection: selection1,
          createRequestId: nextId,
          run: async () => ({ _tag: "Failure", error: new Error("unreachable") }),
        }),
      ).toEqual({ kind: "skipped" });

      releaseFirst({
        _tag: "Failure",
        error: new EnvironmentRpcUnavailableError({ environmentId: envA, message: "Lost reply" }),
      });
      const firstOutcome = await firstRun;
      expect(firstOutcome.kind).toBe("ambiguous");
      expect(sentIds).toHaveLength(1);

      // Reconciles an ambiguous feedback entry immediately if the cut already holds its receipt.
      const cutWithReceipt: ThreadTasksState = {
        ...initialThreadTasksState,
        mode: "direct",
        sync: { kind: "ready" },
        cut: {
          epoch: "a3b295b8-ed9c-4fda-a43d-dd447a8665d0",
          revision: 2,
          ownerAvailability: "complete",
          complete: true,
          ordered: [],
          childrenByParent: new Map(),
          rows: new Map(),
          sources: new Map(),
          receipts: new Map([
            [
              sentIds[0]! as ThreadTaskRequestId,
              { ...receipt, operationId: sentIds[0]! as ThreadTaskRequestId },
            ],
          ]),
          stopAll: null,
        },
      };
      expect(
        resolveThreadTaskFeedbackReceipt(cutWithReceipt, registry.get(store.feedbackAtom(key1)))
          ?.operationId,
      ).toBe(sentIds[0]);

      // Retrying while ambiguous replays the EXACT SAME requestId.
      const replayOutcome = await executeThreadTaskAction({
        registry,
        pendingStore: store,
        ...authority,
        environmentId: envA,
        threadId: threadA,
        selection: selection1,
        createRequestId: nextId,
        requestId: sentIds[0]! as ThreadTaskRequestId,
        run: async (payload) => {
          sentIds.push(payload.requestId);
          return {
            _tag: "Failure",
            error: new ThreadTasksError({ reason: "unavailable" }),
          };
        },
      });
      expect(replayOutcome.kind).toBe("error");
      expect(sentIds[1]).toBe(sentIds[0]);

      // Definite failure clears ambiguity -> next retry mints a BRAND-NEW requestId with original generation.
      const definiteRetry = await executeThreadTaskAction({
        registry,
        pendingStore: store,
        ...authority,
        environmentId: envA,
        threadId: threadA,
        selection: selection1,
        createRequestId: nextId,
        run: async (payload) => {
          sentIds.push(payload.requestId);
          expect(payload.selection).toEqual(selection1);
          return { _tag: "Interrupted" };
        },
      });
      expect(definiteRetry.kind).toBe("ambiguous");
      expect(sentIds[2]).not.toBe(sentIds[1]);

      // A new press mints a new ID even while earlier feedback is ambiguous.
      const freshRetry = await executeThreadTaskAction({
        registry,
        pendingStore: store,
        ...authority,
        environmentId: envA,
        threadId: threadA,
        selection: selection1,
        createRequestId: nextId,
        run: async (payload) => {
          sentIds.push(payload.requestId);
          return {
            _tag: "Success",
            value: {
              version: 1,
              receipt: { ...receipt, operationId: payload.requestId },
            },
          };
        },
      });
      expect(freshRetry.kind).toBe("receipt");
      expect(sentIds[3]).not.toBe(sentIds[2]);

      expect(
        canonicalThreadTaskTargets([
          { kind: "subagent", taskId: NodeId.make("b") },
          { kind: "subagent", taskId: NodeId.make("a") },
          { kind: "subagent", taskId: NodeId.make("a") },
        ]),
      ).toEqual([
        { kind: "subagent", taskId: NodeId.make("a") },
        { kind: "subagent", taskId: NodeId.make("b") },
      ]);
    } finally {
      registry.dispose();
      otherRegistry.dispose();
    }
  });
});

describe("Thread Tasks environment atoms", () => {
  function makeSession(
    capabilities: ServerConfig["environment"]["capabilities"],
    options: {
      readonly directFrames?: ReadonlyArray<ThreadTasksFrameV1>;
      readonly linkedFrames?: ReadonlyArray<ThreadTasksFrameV1>;
      readonly directStream?: (
        input: unknown,
        attempt: number,
      ) => Stream.Stream<ThreadTasksFrameV1, unknown>;
      readonly linkedStream?: (
        input: unknown,
        attempt: number,
      ) => Stream.Stream<ThreadTasksFrameV1, unknown>;
      readonly onDirectSubscribe?: (input: unknown) => void;
      readonly onLinkedSubscribe?: (input: unknown) => void;
      readonly getThreadTaskStop?: (
        input: unknown,
      ) => Effect.Effect<
        ThreadTaskStopPageV1,
        ThreadTasksError | RpcClientError.RpcClientError | Error
      >;
      readonly applyThreadTaskAction?: (
        input: unknown,
      ) => Effect.Effect<
        ApplyThreadTaskActionResultV1,
        ThreadTasksError | RpcClientError.RpcClientError | Error
      >;
    } = {},
  ): RpcSession {
    let directAttempt = 0;
    let linkedAttempt = 0;
    return {
      initialConfig: Effect.succeed({
        environment: { capabilities },
      } as unknown as ServerConfig),
      client: {
        [ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks]: (input: unknown) => {
          const attempt = directAttempt++;
          options.onDirectSubscribe?.(input);
          if (options.directStream) return options.directStream(input, attempt);
          return Stream.fromIterable(options.directFrames ?? []).pipe(Stream.concat(Stream.never));
        },
        [WS_METHODS.peerLinksSubscribeThreadTasks]: (input: unknown) => {
          const attempt = linkedAttempt++;
          options.onLinkedSubscribe?.(input);
          if (options.linkedStream) return options.linkedStream(input, attempt);
          return Stream.fromIterable(options.linkedFrames ?? []).pipe(Stream.concat(Stream.never));
        },
        [ORCHESTRATION_V2_WS_METHODS.getThreadTaskStop]: (input: unknown) =>
          options.getThreadTaskStop?.(input) ??
          Effect.succeed(threadTaskStopReceiptFixtures.history),
        [ORCHESTRATION_V2_WS_METHODS.applyThreadTaskAction]: (input: unknown) =>
          options.applyThreadTaskAction?.(input) ??
          Effect.succeed({
            version: 1 as const,
            receipt: threadTaskStopReceiptFixtures.history.receipts[0]!,
          }),
      },
    } as unknown as RpcSession;
  }

  function makeTestRuntime(
    capabilities: ServerConfig["environment"]["capabilities"],
    options: Parameters<typeof makeSession>[1] & {
      readonly pendingStore?: ReturnType<typeof createThreadTaskPendingStore>;
    } = {},
  ) {
    return Effect.gen(function* () {
      const sessionRef = yield* SubscriptionRef.make<Option.Option<RpcSession>>(Option.none());
      const stateRef = yield* SubscriptionRef.make({
        phase: "connected" as const,
        lastFailure: null,
        reconnectAttempts: 0,
        nextRetryAt: null,
      });
      const session = makeSession(capabilities, options);
      const supervisor = {
        target: { environmentId: local.owner.environmentId, label: "Local" },
        session: sessionRef,
        state: stateRef,
      } as unknown as EnvironmentSupervisor["Service"];
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry, {
            followStream: <A, E, R>(_id: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
              stream.pipe(Stream.provideService(EnvironmentSupervisor, supervisor)),
            run: <A, E, R>(_id: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
              effect.pipe(Effect.provideService(EnvironmentSupervisor, supervisor)),
          } as unknown as EnvironmentRegistry["Service"]),
          Layer.succeed(Clock.Clock, yield* Clock.Clock),
        ),
      );
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      yield* SubscriptionRef.set(sessionRef, Option.some(session));
      return {
        runtime,
        registry,
        sessionRef,
        atoms: createThreadTasksEnvironmentAtoms(
          runtime,
          options.pendingStore ? { pendingStore: options.pendingStore } : undefined,
        ),
      };
    });
  }

  function awaitAtom<A>(
    registry: AtomRegistry.AtomRegistry,
    atom: Atom.Atom<A>,
    predicate: (value: A) => boolean,
  ): Effect.Effect<A> {
    return Effect.scoped(
      Effect.gen(function* () {
        const current = registry.get(atom);
        if (predicate(current)) return current;
        const done = yield* Deferred.make<A>();
        const cancel = registry.subscribe(atom, (value) => {
          if (predicate(value)) Deferred.doneUnsafe(done, Effect.succeed(value));
        });
        yield* Effect.addFinalizer(() => Effect.sync(cancel));
        const rechecked = registry.get(atom);
        if (predicate(rechecked)) return rechecked;
        return yield* Deferred.await(done);
      }),
    );
  }

  it.effect("marks unsupported without subscribing when the destination lacks Tasks flags", () =>
    Effect.gen(function* () {
      const directSubscribe = vi.fn();
      const linkedSubscribe = vi.fn();
      const { registry, atoms, sessionRef } = yield* makeTestRuntime(
        { repositoryIdentity: false },
        {
          onDirectSubscribe: directSubscribe,
          onLinkedSubscribe: linkedSubscribe,
        },
      );

      const directAtom = atoms.directTasksAtom(local.owner);
      yield* AtomRegistry.mount(registry, directAtom);
      const directState = yield* awaitAtom(
        registry,
        directAtom,
        (state) => state.sync.kind === "unavailable",
      );
      expect(selectThreadTasks(directState)).toMatchObject({
        status: "unavailable",
        reason: "unsupported",
      });
      expect(directSubscribe).not.toHaveBeenCalled();

      const linkedAtom = atoms.linkedTasksAtom({
        viaEnvironmentId: local.owner.environmentId,
        environmentId: fixtures.linked.owner.environmentId,
        threadId: fixtures.linked.owner.threadId,
      });
      yield* AtomRegistry.mount(registry, linkedAtom);
      const linkedState = yield* awaitAtom(
        registry,
        linkedAtom,
        (state) => state.sync.kind === "unavailable",
      );
      expect(selectThreadTasks(linkedState)).toMatchObject({
        status: "unavailable",
        reason: "unsupported",
      });
      expect(linkedSubscribe).not.toHaveBeenCalled();

      expect(ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks).toBe(
        "orchestration.subscribeThreadTasks",
      );
      expect(WS_METHODS.peerLinksSubscribeThreadTasks).toBe("peerLinks.subscribeThreadTasks");
      const supported = makeSession(
        { repositoryIdentity: false, threadTasksV1: true },
        {
          onDirectSubscribe: directSubscribe,
          directStream: () => Stream.fromIterable(local.frames).pipe(Stream.concat(Stream.never)),
        },
      );
      yield* SubscriptionRef.set(sessionRef, Option.some(supported));
      yield* awaitAtom(registry, directAtom, (state) => state.sync.kind === "ready");
      expect(directSubscribe).toHaveBeenCalledExactlyOnceWith({ threadId: local.owner.threadId });
      expect(linkedSubscribe).not.toHaveBeenCalled();
    }),
  );

  it.effect(
    "streams direct and linked cuts when advertised, reuses an open full cut, and suspends controls offline",
    () =>
      Effect.gen(function* () {
        const directSubscribe = vi.fn();
        const linkedSubscribe = vi.fn();
        const { registry, sessionRef, atoms } = yield* makeTestRuntime(
          { repositoryIdentity: false, threadTasksV1: true, peerThreadTasksRelayV1: true },
          {
            directFrames: local.frames,
            linkedFrames: fixtures.linked.frames,
            onDirectSubscribe: directSubscribe,
            onLinkedSubscribe: linkedSubscribe,
          },
        );

        const directAtom = atoms.directTasksAtom(local.owner);
        yield* AtomRegistry.mount(registry, directAtom);
        const ready = yield* awaitAtom(
          registry,
          directAtom,
          (state) => state.sync.kind === "ready",
        );
        expect(selectThreadTasks(ready).rowCount).toBe(14);
        expect(directSubscribe).toHaveBeenCalledTimes(1);

        // Mounting a targeted reader while the full cut is open reuses it without subscribing again.
        const targetedAtom = atoms.targetedTasksAtom({
          ...local.owner,
          targets: [{ kind: "subagent", taskId: NodeId.make("omp-native-child") }],
        });
        yield* AtomRegistry.mount(registry, targetedAtom);
        const targeted = registry.get(targetedAtom);
        expect(selectThreadTasks(targeted).status).toBe("ready");
        expect(directSubscribe).toHaveBeenCalledTimes(1);

        // Linked read streams in read-only mode when peerThreadTasksRelayV1 is advertised.
        const linkedAtom = atoms.linkedTasksAtom({
          viaEnvironmentId: local.owner.environmentId,
          environmentId: fixtures.linked.owner.environmentId,
          threadId: fixtures.linked.owner.threadId,
        });
        yield* AtomRegistry.mount(registry, linkedAtom);
        const linkedReady = yield* awaitAtom(
          registry,
          linkedAtom,
          (state) => state.sync.kind === "ready",
        );
        expect(selectThreadTasks(linkedReady)).toMatchObject({
          status: "ready",
          rowCount: 14,
          stopAll: null,
        });
        expect(selectThreadTaskAction(linkedReady, keys.held)).toBeNull();
        expect(linkedSubscribe).toHaveBeenCalledTimes(1);

        // Dropping the session retains the prior cut as stale with controls suspended.
        yield* SubscriptionRef.set(sessionRef, Option.none());
        const offline = yield* awaitAtom(
          registry,
          directAtom,
          (state) => state.sync.kind === "unavailable",
        );
        expect(selectThreadTasks(offline)).toMatchObject({
          status: "unavailable",
          reason: "offline",
          stale: true,
          rowCount: 14,
        });
        expect(selectThreadTaskAction(offline, keys.held)).toBeNull();

        const freshEpoch = "ce9fd1d0-a27a-4a18-8594-b375ddee399c";
        yield* SubscriptionRef.set(
          sessionRef,
          Option.some(
            makeSession(
              { repositoryIdentity: false, threadTasksV1: true },
              {
                directFrames: fixtures.idle.frames.map((frame) => ({
                  ...frame,
                  epoch: freshEpoch,
                })),
                onDirectSubscribe: directSubscribe,
              },
            ),
          ),
        );
        const fresh = yield* awaitAtom(
          registry,
          directAtom,
          (state) => state.sync.kind === "ready" && state.cut?.epoch === freshEpoch,
        );
        expect(selectThreadTasks(fresh)).toMatchObject({ rowCount: 0, stale: false });
        expect(directSubscribe).toHaveBeenCalledTimes(2);
      }),
  );

  it.effect("opens a narrow targeted subscription when the full Tasks cut is closed", () =>
    Effect.gen(function* () {
      const directSubscribe = vi.fn();
      const { registry, atoms } = yield* makeTestRuntime(
        { repositoryIdentity: false, threadTasksV1: true },
        { directFrames: fixtures.targeted.frames, onDirectSubscribe: directSubscribe },
      );
      const targetedAtom = atoms.targetedTasksAtom({
        environmentId: fixtures.targeted.owner.environmentId,
        threadId: fixtures.targeted.owner.threadId,
        targets: [{ kind: "subagent", taskId: NodeId.make("native-child") }],
      });
      yield* AtomRegistry.mount(registry, targetedAtom);
      const ready = yield* awaitAtom(
        registry,
        targetedAtom,
        (state) => state.sync.kind === "ready",
      );
      expect(selectThreadTasks(ready)).toMatchObject({
        status: "ready",
        rowCount: 2,
        stopAll: null,
      });
      expect(directSubscribe).toHaveBeenCalledExactlyOnceWith({
        threadId: ThreadId.make("thread"),
        targets: [{ kind: "subagent", taskId: NodeId.make("native-child") }],
      });
    }),
  );

  it.effect.each(["direct", "targeted", "linked"] as const)(
    "recovers %s cuts on cold gap, warm gap, and same-socket decode or transport restart",
    (mode) =>
      Effect.gen(function* () {
        const sourceFixture =
          mode === "direct" ? local : mode === "targeted" ? fixtures.targeted : fixtures.linked;
        const firstEpoch = sourceFixture.frames[0]!.epoch;
        const secondEpoch = "11111111-1111-4111-8111-111111111111";
        const thirdEpoch = "22222222-2222-4222-8222-222222222222";
        const fourthEpoch = "33333333-3333-4333-8333-333333333333";
        const reEpoch = (
          frames: ReadonlyArray<ThreadTasksFrameV1>,
          epoch: string,
        ): ReadonlyArray<ThreadTasksFrameV1> => frames.map((entry) => ({ ...entry, epoch }));

        // Attempt 0 cold-gaps, attempt 1 warm-gaps, and attempt 2 recovers on a fresh epoch.
        const warmGate = yield* Deferred.make<void>();
        const subscribeCounts = { count: 0 };
        const makeAttemptStream = (_input: unknown, attempt: number) => {
          subscribeCounts.count += 1;
          if (attempt === 0) {
            return Stream.fromIterable([
              sourceFixture.frames[0]!,
              sourceFixture.frames.at(-1)!,
            ]).pipe(Stream.concat(Stream.never));
          }
          if (attempt === 1) {
            const valid = reEpoch(sourceFixture.frames, secondEpoch);
            return Stream.fromIterable(valid).pipe(
              Stream.concat(
                Stream.fromEffect(Deferred.await(warmGate)).pipe(
                  Stream.map((): ThreadTasksFrameV1 => ({
                    version: 1,
                    epoch: secondEpoch,
                    revision: 2,
                    kind: "patch",
                    baseRevision: 1,
                    index: 1,
                    upserts: [],
                    removes: [],
                  })),
                ),
              ),
              Stream.concat(Stream.never),
            );
          }
          return Stream.fromIterable(reEpoch(sourceFixture.frames, thirdEpoch)).pipe(
            Stream.concat(Stream.never),
          );
        };

        const { registry, sessionRef, atoms } = yield* makeTestRuntime(
          { repositoryIdentity: false, threadTasksV1: true, peerThreadTasksRelayV1: true },
          mode === "linked"
            ? { linkedStream: makeAttemptStream }
            : { directStream: makeAttemptStream },
        );

        const atom =
          mode === "direct"
            ? atoms.directTasksAtom(local.owner)
            : mode === "targeted"
              ? atoms.targetedTasksAtom({
                  ...fixtures.targeted.owner,
                  targets: [{ kind: "subagent", taskId: NodeId.make("native-child") }],
                })
              : atoms.linkedTasksAtom({
                  viaEnvironmentId: local.owner.environmentId,
                  environmentId: fixtures.linked.owner.environmentId,
                  threadId: fixtures.linked.owner.threadId,
                });

        yield* AtomRegistry.mount(registry, atom);
        const coldGap = yield* awaitAtom(
          registry,
          atom,
          (state) => state.sync.kind === "unavailable" && state.sync.reason === "incomplete",
        );
        const firstConnId = coldGap.connectionId;
        expect(selectThreadTaskAction(coldGap, keys.held)).toBeNull();

        // Advance TestClock to let bounded same-socket retry open a fresh connectionId and recover.
        yield* TestClock.adjust("2 seconds");
        const recoveredCold = yield* awaitAtom(
          registry,
          atom,
          (state) => state.sync.kind === "ready" && state.cut?.epoch === secondEpoch,
        );
        expect(recoveredCold.connectionId).not.toBe(firstConnId);
        expect(subscribeCounts.count).toBe(2);

        // Trigger warm gap on the ready cut: actions must suspend immediately, then recover on new epoch.
        yield* Deferred.succeed(warmGate, undefined);
        const warmGap = yield* awaitAtom(
          registry,
          atom,
          (state) => state.sync.kind === "unavailable" && state.sync.reason === "incomplete",
        );
        expect(selectThreadTasks(warmGap).stale).toBe(true);
        expect(selectThreadTaskAction(warmGap, keys.held)).toBeNull();

        yield* TestClock.adjust("2 seconds");
        const recoveredWarm = yield* awaitAtom(
          registry,
          atom,
          (state) => state.sync.kind === "ready" && state.cut?.epoch === thirdEpoch,
        );
        expect(recoveredWarm.connectionId).not.toBe(recoveredCold.connectionId);
        expect(subscribeCounts.count).toBe(3);

        // Replace socket with a session whose attempt 0 dies with a chunk decode defect after ready,
        // and whose attempt 1 fails with a transport error after ready, then attempt 2 recovers.
        const decodeGate = yield* Deferred.make<void>();
        const transportGate = yield* Deferred.make<void>();
        const decodeError = (() => {
          try {
            decodeUnknownFrame({ kind: "invalid" });
          } catch (error) {
            return error;
          }
          return new Error("unreachable");
        })();
        const transportError = new RpcClientError.RpcClientError({
          reason: new RpcClientError.RpcClientDefect({
            message: "stream dropped",
            cause: new Error("stream dropped"),
          }),
        });
        const nextSessionStream = (_input: unknown, attempt: number) => {
          if (attempt === 0) {
            return Stream.fromIterable(reEpoch(sourceFixture.frames, firstEpoch)).pipe(
              Stream.concat(
                Stream.fromEffect(Deferred.await(decodeGate)).pipe(
                  Stream.flatMap(() => Stream.failCause(Cause.die(decodeError))),
                ),
              ),
            );
          }
          if (attempt === 1) {
            return Stream.fromIterable(reEpoch(sourceFixture.frames, secondEpoch)).pipe(
              Stream.concat(
                Stream.fromEffect(Deferred.await(transportGate)).pipe(
                  Stream.flatMap(() => Stream.fail(transportError)),
                ),
              ),
            );
          }
          return Stream.fromIterable(reEpoch(sourceFixture.frames, fourthEpoch)).pipe(
            Stream.concat(Stream.never),
          );
        };
        const replacement = makeSession(
          { repositoryIdentity: false, threadTasksV1: true, peerThreadTasksRelayV1: true },
          mode === "linked"
            ? { linkedStream: nextSessionStream }
            : { directStream: nextSessionStream },
        );
        yield* SubscriptionRef.set(sessionRef, Option.some(replacement));
        const readyOnReplacement = yield* awaitAtom(
          registry,
          atom,
          (state) => state.sync.kind === "ready" && state.cut?.epoch === firstEpoch,
        );
        if (mode !== "linked") {
          expect(selectThreadTaskAction(readyOnReplacement, keys.held)).not.toBeNull();
        }

        // Chunk decode defect suspends actions immediately, then restarts on same socket with fresh epoch.
        yield* Deferred.succeed(decodeGate, undefined);
        const afterDecode = yield* awaitAtom(
          registry,
          atom,
          (state) => state.sync.kind === "unavailable" && state.sync.reason === "incomplete",
        );
        expect(selectThreadTaskAction(afterDecode, keys.held)).toBeNull();
        yield* TestClock.adjust("2 seconds");
        const afterDecodeRecovery = yield* awaitAtom(
          registry,
          atom,
          (state) => state.sync.kind === "ready" && state.cut?.epoch === secondEpoch,
        );
        expect(afterDecodeRecovery.connectionId).not.toBe(readyOnReplacement.connectionId);

        // Transport failure on same socket suspends actions immediately, then restarts with fresh epoch.
        yield* Deferred.succeed(transportGate, undefined);
        const afterTransport = yield* awaitAtom(
          registry,
          atom,
          (state) => state.sync.kind === "unavailable" && state.sync.reason === "offline",
        );
        expect(selectThreadTaskAction(afterTransport, keys.held)).toBeNull();
        yield* TestClock.adjust("5 seconds");
        const finalReady = yield* awaitAtom(
          registry,
          atom,
          (state) => state.sync.kind === "ready" && state.cut?.epoch === fourthEpoch,
        );
        expect(finalReady.connectionId).not.toBe(afterDecodeRecovery.connectionId);
      }),
  );

  it.effect(
    "bounds same-socket retries, drops obsolete frames, and recovers cleanly on socket replacement",
    () =>
      Effect.gen(function* () {
        let attempts = 0;
        const finalizedAttempts: number[] = [];
        const oldSessionQueue = yield* Queue.unbounded<ThreadTasksFrameV1>();
        const { registry, sessionRef, atoms } = yield* makeTestRuntime(
          { repositoryIdentity: false, threadTasksV1: true },
          {
            directStream: (_input, attempt) => {
              attempts += 1;
              return Stream.fromIterable([local.frames[0]!, local.frames.at(-1)!]).pipe(
                Stream.concat(Stream.fromQueue(oldSessionQueue)),
                Stream.ensuring(Effect.sync(() => finalizedAttempts.push(attempt))),
              );
            },
          },
        );

        const atom = atoms.directTasksAtom(local.owner);
        yield* AtomRegistry.mount(registry, atom);
        yield* awaitAtom(
          registry,
          atom,
          (state) => state.sync.kind === "unavailable" && state.sync.reason === "incomplete",
        );

        // Advance clock far beyond backoff to verify retries stop at a finite bound.
        for (let step = 0; step < 8; step += 1) {
          yield* TestClock.adjust("5 seconds");
        }
        const boundedAttempts = attempts;
        expect(boundedAttempts).toBeGreaterThan(1);
        expect(boundedAttempts).toBeLessThanOrEqual(5);
        expect(registry.get(atom).sync).toEqual({ kind: "unavailable", reason: "incomplete" });

        // Replacing the socket resets the retry budget and ignores late obsolete frames from old socket.
        const freshEpoch = "44444444-4444-4444-8444-444444444444";
        const newSession = makeSession(
          { repositoryIdentity: false, threadTasksV1: true },
          {
            directFrames: fixtures.idle.frames.map((entry) => ({ ...entry, epoch: freshEpoch })),
          },
        );
        yield* SubscriptionRef.set(sessionRef, Option.some(newSession));
        yield* Queue.offer(oldSessionQueue, local.frames[0]!);
        const recovered = yield* awaitAtom(
          registry,
          atom,
          (state) => state.sync.kind === "ready" && state.cut?.epoch === freshEpoch,
        );
        expect(selectThreadTasks(recovered)).toMatchObject({
          status: "ready",
          rowCount: 0,
          complete: true,
        });
        expect(finalizedAttempts.length).toBe(boundedAttempts);
      }),
  );

  it.effect.each(["direct", "targeted", "linked"] as const)(
    "suspends actions immediately and retries boundedly when a %s durable feed ends cleanly after ready or before reset",
    (mode) =>
      Effect.gen(function* () {
        const sourceFixture =
          mode === "direct" ? local : mode === "targeted" ? fixtures.targeted : fixtures.linked;
        const freshEpoch = "55555555-5555-4555-8555-555555555555";
        const reEpoch = (epoch: string): ReadonlyArray<ThreadTasksFrameV1> =>
          sourceFixture.frames.map((entry) => ({ ...entry, epoch }));

        // Attempt 0 ends cleanly before any reset; attempt 1 reaches ready then ends cleanly via gate;
        // attempt 2 recovers on a fresh epoch.
        const readyEofGate = yield* Deferred.make<void>();
        const readyEofFinalized = yield* Deferred.make<void>();
        let starts = 0;
        const streamForMode = (_input: unknown, attempt: number) => {
          starts += 1;
          if (attempt === 0) {
            return Stream.empty;
          }
          if (attempt === 1) {
            return Stream.fromIterable(sourceFixture.frames).pipe(
              Stream.concat(Stream.fromEffect(Deferred.await(readyEofGate)).pipe(Stream.drain)),
              Stream.ensuring(Deferred.succeed(readyEofFinalized, undefined)),
            );
          }
          return Stream.fromIterable(reEpoch(freshEpoch)).pipe(Stream.concat(Stream.never));
        };

        const { registry, sessionRef, atoms } = yield* makeTestRuntime(
          { repositoryIdentity: false, threadTasksV1: true, peerThreadTasksRelayV1: true },
          mode === "linked" ? { linkedStream: streamForMode } : { directStream: streamForMode },
        );

        const atom =
          mode === "direct"
            ? atoms.directTasksAtom(local.owner)
            : mode === "targeted"
              ? atoms.targetedTasksAtom({
                  ...fixtures.targeted.owner,
                  targets: [{ kind: "subagent", taskId: NodeId.make("native-child") }],
                })
              : atoms.linkedTasksAtom({
                  viaEnvironmentId: local.owner.environmentId,
                  environmentId: fixtures.linked.owner.environmentId,
                  threadId: fixtures.linked.owner.threadId,
                });

        yield* AtomRegistry.mount(registry, atom);

        // Empty EOF before first reset must not stay loading; transitions to offline and retries.
        const afterEmptyEof = yield* awaitAtom(
          registry,
          atom,
          (state) => state.sync.kind === "unavailable" && state.sync.reason === "offline",
        );
        expect(afterEmptyEof.cut).toBeNull();
        expect(starts).toBe(1);

        yield* TestClock.adjust("2 seconds");
        const ready = yield* awaitAtom(
          registry,
          atom,
          (state) => state.sync.kind === "ready" && state.cut !== null,
        );
        expect(starts).toBe(2);
        if (mode !== "linked") {
          expect(selectThreadTaskAction(ready, keys.held)).not.toBeNull();
        }

        // Clean EOF after ready immediately suspends controls, then recovers on a fresh cut.
        yield* Deferred.succeed(readyEofGate, undefined);
        yield* Deferred.await(readyEofFinalized);
        const afterReadyEof = yield* awaitAtom(
          registry,
          atom,
          (state) => state.sync.kind === "unavailable" && state.sync.reason === "offline",
        );
        expect(selectThreadTasks(afterReadyEof).stale).toBe(true);
        expect(selectThreadTaskAction(afterReadyEof, keys.held)).toBeNull();
        expect(selectThreadTasks(afterReadyEof).stopAll).toBeNull();

        yield* TestClock.adjust("2 seconds");
        const recovered = yield* awaitAtom(
          registry,
          atom,
          (state) => state.sync.kind === "ready" && state.cut?.epoch === freshEpoch,
        );
        expect(recovered.connectionId).not.toBe(ready.connectionId);
        expect(starts).toBe(3);

        // Exhausting repeated clean EOFs stays strictly bounded and leaves actions suspended.
        let eofOnlyStarts = 0;
        const eofOnlyStream = () => {
          eofOnlyStarts += 1;
          return Stream.fromIterable(sourceFixture.frames);
        };
        const boundedSession = makeSession(
          { repositoryIdentity: false, threadTasksV1: true, peerThreadTasksRelayV1: true },
          mode === "linked" ? { linkedStream: eofOnlyStream } : { directStream: eofOnlyStream },
        );
        yield* SubscriptionRef.set(sessionRef, Option.some(boundedSession));
        yield* awaitAtom(
          registry,
          atom,
          (state) => state.sync.kind === "unavailable" && state.sync.reason === "offline",
        );
        for (let step = 0; step < 8; step += 1) {
          yield* TestClock.adjust("5 seconds");
        }
        expect(eofOnlyStarts).toBe(4);
        const exhausted = registry.get(atom);
        expect(exhausted.sync).toEqual({ kind: "unavailable", reason: "offline" });
        expect(selectThreadTaskAction(exhausted, keys.held)).toBeNull();
      }),
  );

  it.effect(
    "retries transient PeerLinkThreadReadError(unreachable) boundedly while keeping denial, expiry, and incompatibility terminal",
    () =>
      Effect.gen(function* () {
        const freshEpoch = "66666666-6666-4666-8666-666666666666";
        const lossGate = yield* Deferred.make<void>();
        let linkedStarts = 0;
        const unreachableError = new PeerLinkThreadReadError({
          reason: "unreachable",
          label: "Studio",
          message: "Peer unreachable",
        });

        const { registry, sessionRef, atoms } = yield* makeTestRuntime(
          { repositoryIdentity: false, threadTasksV1: true, peerThreadTasksRelayV1: true },
          {
            linkedStream: (_input, attempt) => {
              linkedStarts += 1;
              if (attempt === 0) {
                return Stream.fromIterable(fixtures.linked.frames).pipe(
                  Stream.concat(
                    Stream.fromEffect(Deferred.await(lossGate)).pipe(
                      Stream.flatMap(() => Stream.fail(unreachableError)),
                    ),
                  ),
                );
              }
              return Stream.fromIterable(
                fixtures.linked.frames.map((entry) => ({ ...entry, epoch: freshEpoch })),
              ).pipe(Stream.concat(Stream.never));
            },
          },
        );

        const linkedAtom = atoms.linkedTasksAtom({
          viaEnvironmentId: local.owner.environmentId,
          environmentId: fixtures.linked.owner.environmentId,
          threadId: fixtures.linked.owner.threadId,
        });
        yield* AtomRegistry.mount(registry, linkedAtom);
        yield* awaitAtom(registry, linkedAtom, (state) => state.sync.kind === "ready");
        expect(linkedStarts).toBe(1);

        yield* Deferred.succeed(lossGate, undefined);
        const offline = yield* awaitAtom(
          registry,
          linkedAtom,
          (state) => state.sync.kind === "unavailable" && state.sync.reason === "offline",
        );
        expect(selectThreadTasks(offline).stale).toBe(true);

        yield* TestClock.adjust("2 seconds");
        const recovered = yield* awaitAtom(
          registry,
          linkedAtom,
          (state) => state.sync.kind === "ready" && state.cut?.epoch === freshEpoch,
        );
        expect(recovered.cut?.epoch).toBe(freshEpoch);
        expect(linkedStarts).toBe(2);

        // Terminal peer errors (denial, expiry, incompatibility) discard the cut and never retry.
        for (const terminal of [
          { reason: "rejected" as const, expected: "permission_denied" as const },
          { reason: "disabled" as const, expected: "permission_denied" as const },
          { reason: "expired" as const, expected: "expired" as const },
          { reason: "incompatible" as const, expected: "unsupported" as const },
        ]) {
          let terminalStarts = 0;
          const terminalSession = makeSession(
            { repositoryIdentity: false, threadTasksV1: true, peerThreadTasksRelayV1: true },
            {
              linkedStream: () => {
                terminalStarts += 1;
                return Stream.fail(
                  new PeerLinkThreadReadError({
                    reason: terminal.reason,
                    label: "Studio",
                    message: `Terminal ${terminal.reason}`,
                  }),
                );
              },
            },
          );
          yield* SubscriptionRef.set(sessionRef, Option.some(terminalSession));
          const state = yield* awaitAtom(
            registry,
            linkedAtom,
            (next) => next.sync.kind === "unavailable" && next.sync.reason === terminal.expected,
          );
          expect(state.cut).toBeNull();
          for (let step = 0; step < 4; step += 1) {
            yield* TestClock.adjust("5 seconds");
          }
          expect(terminalStarts).toBe(1);
        }
      }),
  );

  it.effect(
    "releases full-cut registration on final unmount, returns retained readers to narrow cuts, and keeps reuse active in both orders",
    () =>
      Effect.gen(function* () {
        const started: string[] = [];
        const finalized = yield* Queue.unbounded<string>();
        const { registry, atoms } = yield* makeTestRuntime(
          { repositoryIdentity: false, threadTasksV1: true },
          {
            directStream: (input) => {
              const kind =
                typeof input === "object" && input !== null && "targets" in input
                  ? "narrow"
                  : "full";
              started.push(kind);
              const frames = kind === "full" ? local.frames : fixtures.targeted.frames;
              return Stream.fromIterable(frames).pipe(
                Stream.concat(Stream.never),
                Stream.ensuring(Queue.offer(finalized, kind)),
              );
            },
          },
        );

        const directAtom = atoms.directTasksAtom(local.owner);
        const targetedAtom = atoms.targetedTasksAtom({
          ...local.owner,
          targets: [{ kind: "subagent", taskId: NodeId.make("native-child") }],
        });

        // Order A: narrow opens first, then full opens (narrow reuses full), then full closes (returns to narrow).
        const unmountTargeted = registry.mount(targetedAtom);
        yield* awaitAtom(
          registry,
          targetedAtom,
          (state) => state.sync.kind === "ready" && state.mode === "targeted",
        );
        expect(started).toEqual(["narrow"]);

        const unmountFull1 = registry.mount(directAtom);
        const unmountFull2 = registry.mount(directAtom);
        yield* awaitAtom(
          registry,
          targetedAtom,
          (state) => state.sync.kind === "ready" && state.mode === "direct",
        );
        expect(started).toEqual(["narrow", "full"]);
        expect(yield* Queue.take(finalized)).toBe("narrow");

        // Releasing one of two full readers keeps the full cut open and reused.
        unmountFull1();
        expect(selectThreadTasks(registry.get(targetedAtom)).rowCount).toBe(14);

        // Releasing the last full reader closes the full RPC and reopens the narrow RPC.
        unmountFull2();
        const returnedToNarrow = yield* awaitAtom(
          registry,
          targetedAtom,
          (state) => state.sync.kind === "ready" && state.mode === "targeted",
        );
        expect(selectThreadTasks(returnedToNarrow).rowCount).toBe(2);
        expect(started).toEqual(["narrow", "full", "narrow"]);
        expect(yield* Queue.take(finalized)).toBe("full");
        unmountTargeted();
        expect(yield* Queue.take(finalized)).toBe("narrow");

        // Order B: full opens first and reaches ready with no narrow reader; mounting narrow reuses full without a second RPC.
        started.length = 0;
        const unmountFullB = registry.mount(directAtom);
        yield* awaitAtom(
          registry,
          directAtom,
          (state) => state.sync.kind === "ready" && selectThreadTasks(state).rowCount === 14,
        );
        expect(started).toEqual(["full"]);

        const unmountTargetedB = registry.mount(targetedAtom);
        expect(registry.get(targetedAtom).mode).toBe("direct");
        expect(selectThreadTasks(registry.get(targetedAtom)).rowCount).toBe(14);
        expect(started).toEqual(["full"]);

        // Closing full while narrow remains open returns narrow to its own stream and finalizes full.
        unmountFullB();
        const narrowAfterFullB = yield* awaitAtom(
          registry,
          targetedAtom,
          (state) => state.sync.kind === "ready" && state.mode === "targeted",
        );
        expect(selectThreadTasks(narrowAfterFullB).rowCount).toBe(2);
        expect(started).toEqual(["full", "narrow"]);
        expect(yield* Queue.take(finalized)).toBe("full");

        unmountTargetedB();
        expect(yield* Queue.take(finalized)).toBe("narrow");
      }),
  );

  it.effect(
    "gates receiptPage and clears keep-alive feedback when session or read authority changes",
    () =>
      Effect.gen(function* () {
        const pendingStore = createThreadTaskPendingStore();
        const started = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<typeof threadTaskStopReceiptFixtures.history>();
        const { registry, sessionRef, atoms } = yield* makeTestRuntime(
          { repositoryIdentity: false, threadTasksV1: true, threadTaskActionsV1: true },
          {
            directFrames: local.frames,
            pendingStore,
            getThreadTaskStop: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFirst)),
              ),
          },
        );

        const feedbackKey = threadTaskSelectionPendingKey(
          local.owner.environmentId,
          local.owner.threadId,
          {
            kind: "all",
            actionSetStamp: "1".repeat(64),
          },
        );
        const directAtom = atoms.directTasksAtom(local.owner);
        const unmountDirect = registry.mount(directAtom);
        const state1 = yield* awaitAtom(
          registry,
          directAtom,
          (state) => state.sync.kind === "ready",
        );
        const sessionAccessKey = registry.get(
          atoms.readAccessAtom(local.owner.environmentId),
        ).accessKey;
        const feedbackTicket = pendingStore.begin(registry, feedbackKey, {
          authorityKey: sessionAccessKey,
        })!;
        pendingStore.finish(registry, feedbackTicket, { kind: "error", reason: "unavailable" });
        expect(registry.get(pendingStore.feedbackAtom(feedbackKey))).toEqual({
          kind: "error",
          reason: "unavailable",
          authorityKey: sessionAccessKey,
        });
        const authKey1 = threadTasksReadAuthorityKey(state1);
        const readAccess1 = registry.get(atoms.readAccessAtom(local.owner.environmentId));
        expect(hasThreadTasksReadAccess(state1)).toBe(true);
        expect(canPageThreadTaskReceipts(state1, readAccess1)).toBe(true);
        expect(canPageThreadTaskReceipts(state1, { readable: true, actionsSupported: false })).toBe(
          false,
        );
        expect(
          canPageThreadTaskReceipts(
            { ...state1, mode: "linked" },
            { readable: true, actionsSupported: true },
          ),
        ).toBe(false);
        expect(authKey1).not.toBeNull();

        // Start a receipt page on session 1 using session 1's accessKey.
        expect(sessionAccessKey).not.toBeNull();
        const pageAtom1 = atoms.receiptPage({
          environmentId: local.owner.environmentId,
          input: { threadId: local.owner.threadId, page: { kind: "history" } },
          authorityKey: sessionAccessKey!,
        });
        const unmountPage1 = registry.mount(pageAtom1);
        yield* Deferred.await(started);

        // Replace session with a new session whose receiptPage returns a distinct empty history.
        const emptyHistory = {
          version: 1 as const,
          kind: "history" as const,
          receipts: [],
        };
        const session2 = makeSession(
          { repositoryIdentity: false, threadTasksV1: true, threadTaskActionsV1: true },
          {
            directFrames: local.frames,
            getThreadTaskStop: () => Effect.succeed(emptyHistory),
          },
        );
        yield* SubscriptionRef.set(sessionRef, Option.some(session2));
        const state2 = yield* awaitAtom(
          registry,
          directAtom,
          (state) => state.sync.kind === "ready" && state.connectionId !== state1.connectionId,
        );
        // Late response from session 1 resolves after session replacement.
        yield* Deferred.succeed(releaseFirst, threadTaskStopReceiptFixtures.history);

        // Keep-alive feedback from session 1 was cleared on session replacement.
        expect(registry.get(pendingStore.feedbackAtom(feedbackKey))).toBeNull();
        const authKey2 = threadTasksReadAuthorityKey(state2);
        expect(authKey2).not.toBeNull();
        expect(authKey2).not.toBe(authKey1);
        const sessionAccessKey2 = registry.get(
          atoms.readAccessAtom(local.owner.environmentId),
        ).accessKey;
        expect(sessionAccessKey2).not.toBeNull();
        expect(sessionAccessKey2).not.toBe(sessionAccessKey);

        // Session 2's receiptPage under sessionAccessKey2 gets session 2's response, never session 1's cached page.
        const pageAtom2 = atoms.receiptPage({
          environmentId: local.owner.environmentId,
          input: { threadId: local.owner.threadId, page: { kind: "history" } },
          authorityKey: sessionAccessKey2!,
        });
        const unmountPage2 = registry.mount(pageAtom2);
        const page2Result = yield* awaitAtom(
          registry,
          pageAtom2,
          (result) => AsyncResult.isSuccess(result) && !result.waiting,
        );
        expect(AsyncResult.isSuccess(page2Result) && page2Result.value).toEqual(emptyHistory);

        // Revoking read access clears authority key and disables receipt paging.
        const denied = reduceThreadTasks(state2, {
          kind: "unavailable",
          connectionId: state2.connectionId!,
          reason: "permission_denied",
        });
        expect(hasThreadTasksReadAccess(denied)).toBe(false);
        expect(canPageThreadTaskReceipts(denied, { readable: false, actionsSupported: true })).toBe(
          false,
        );
        expect(threadTasksReadAuthorityKey(denied)).toBeNull();

        // A session with read access but threadTaskActionsV1 off offers no receipt paging and sends 0 page RPCs.
        let readOnlyPageCalls = 0;
        const readOnlySession = makeSession(
          { repositoryIdentity: false, threadTasksV1: true },
          {
            directFrames: local.frames,
            getThreadTaskStop: () => {
              readOnlyPageCalls += 1;
              return Effect.succeed(emptyHistory);
            },
          },
        );
        yield* SubscriptionRef.set(sessionRef, Option.some(readOnlySession));
        const stateReadOnly = yield* awaitAtom(
          registry,
          directAtom,
          (state) => state.sync.kind === "ready" && state.connectionId !== state2.connectionId,
        );
        const readOnlyAccess = registry.get(atoms.readAccessAtom(local.owner.environmentId));
        expect(readOnlyAccess.readable).toBe(true);
        expect(readOnlyAccess.actionsSupported).toBe(false);
        expect(canPageThreadTaskReceipts(stateReadOnly, readOnlyAccess)).toBe(false);
        const blockedFetch = yield* Effect.promise(() =>
          atoms.fetchReceiptPage(registry, {
            environmentId: local.owner.environmentId,
            expectedAccessKey: readOnlyAccess.accessKey,
            input: { threadId: local.owner.threadId, page: { kind: "history" } },
          }),
        );
        expect(AsyncResult.isFailure(blockedFetch)).toBe(true);
        const blockedPageAtom = atoms.receiptPage({
          environmentId: local.owner.environmentId,
          authorityKey: readOnlyAccess.accessKey!,
          input: { threadId: local.owner.threadId, page: { kind: "history" } },
        });
        const unmountBlockedPage = registry.mount(blockedPageAtom);
        const blockedPageResult = yield* awaitAtom(
          registry,
          blockedPageAtom,
          (result) => AsyncResult.isFailure(result) && !result.waiting,
        );
        expect(AsyncResult.isFailure(blockedPageResult)).toBe(true);
        expect(readOnlyPageCalls).toBe(0);
        unmountBlockedPage();

        unmountPage2();
        unmountPage1();
        unmountDirect();
      }),
  );

  it.effect(
    "replays ambiguous requests by requestId on authorized reconnect and keeps original generation for definite retries",
    () =>
      Effect.gen(function* () {
        const pendingStore = createThreadTaskPendingStore();
        const selectionA = {
          kind: "row" as const,
          action: "removeQueued" as const,
          locator: { kind: "run" as const, runId: RunId.make("run-queued-a") },
          expectedGeneration: "a".repeat(64),
        };
        const requestIdA = ThreadTaskRequestId.make("11111111-1111-4111-8111-111111111111");
        const keyA = threadTaskSelectionPendingKey(
          local.owner.environmentId,
          local.owner.threadId,
          selectionA,
        );

        // Lost transport response is classified ambiguous; definite errors distinguish retryable vs non-retryable.
        expect(
          classifyThreadTaskActionError(
            new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "socket closed",
                cause: new Error("socket closed"),
              }),
            }),
          ),
        ).toEqual({ kind: "ambiguous", reason: "unavailable" });
        expect(
          classifyThreadTaskActionError(new ThreadTasksError({ reason: "unavailable" })),
        ).toEqual({ kind: "definite", reason: "unavailable", retryable: true });
        expect(
          classifyThreadTaskActionError(new ThreadTasksError({ reason: "unsupported" })),
        ).toEqual({ kind: "definite", reason: "unsupported", retryable: false });

        const replayedInputs: Array<unknown> = [];
        const replayDone = yield* Deferred.make<void>();
        const confirmedReceipt = {
          ...threadTaskStopReceiptFixtures.history.receipts[0]!,
          operationId: requestIdA,
          selectionKind: "row" as const,
          settled: true,
          totals: {
            accepted: 0,
            outstanding: 0,
            confirmed: 1,
            ended: 0,
            refused: 0,
            unsupported: 0,
            failed: 0,
          },
        };

        const initialPrepared = makePreparedBearer(local.owner.environmentId, "conn-replay");
        const initialSocket = makeSession(
          { repositoryIdentity: false, threadTasksV1: true, threadTaskActionsV1: true },
          { directFrames: local.frames },
        );
        const sessionRef = yield* SubscriptionRef.make(Option.some(initialSocket));
        const preparedRef = yield* SubscriptionRef.make(Option.some(initialPrepared));
        const supervisor = {
          target: initialPrepared.target,
          session: sessionRef,
          prepared: preparedRef,
        } as unknown as EnvironmentSupervisor["Service"];
        const socketSessions = Atom.family((_env: EnvironmentId) =>
          Atom.make<AsyncResult.AsyncResult<ThreadTasksSocketSessionState, unknown>>(
            AsyncResult.initial(),
          ),
        );
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        registry.mount(socketSessions(local.owner.environmentId));
        const authorizedSession = makeAuthSession({
          permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        });
        registry.set(
          socketSessions(local.owner.environmentId),
          AsyncResult.success({ socket: initialSocket, session: authorizedSession }),
        );
        const runtime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(Clock.Clock, yield* Clock.Clock),
            Layer.succeed(EnvironmentRegistry, {
              followStream: <A, E, R>(_id: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
                stream.pipe(Stream.provideService(EnvironmentSupervisor, supervisor)),
              run: <A, E, R>(_id: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
                effect.pipe(Effect.provideService(EnvironmentSupervisor, supervisor)),
            } as unknown as EnvironmentRegistry["Service"]),
          ),
        );
        const atoms = createThreadTasksEnvironmentAtoms(runtime, {
          pendingStore,
          socketSessionStateAtom: socketSessions,
        });
        const directAtom = atoms.directTasksAtom(local.owner);
        const unmount = registry.mount(directAtom);
        const state1 = yield* awaitAtom(
          registry,
          directAtom,
          (state) => state.sync.kind === "ready",
        );
        const access1 = registry.get(atoms.readAccessAtom(local.owner.environmentId));
        expect(access1.readable).toBe(true);
        const snapshot1 = registry.get(atoms.accessSnapshotAtom(local.owner.environmentId));
        expect(snapshot1.kind).toBe("ready");

        // Record an ambiguous request admitted under the ready route and authority.
        const ticketA = pendingStore.begin(registry, keyA, { authorityKey: access1.accessKey })!;
        pendingStore.finish(registry, ticketA, {
          kind: "ambiguous",
          request: {
            environmentId: local.owner.environmentId,
            threadId: local.owner.threadId,
            selection: selectionA,
            requestId: requestIdA,
            authorityKey: access1.accessKey,
          },
          reason: "unavailable",
        });

        // Replaying while ambiguous reuses the exact same requestId and original selection.
        expect(
          resolveThreadTaskRetryAction({
            ready: true,
            capturedSelection: selectionA,
            feedback: registry.get(pendingStore.feedbackAtom(keyA)),
            rowStop: null,
          }),
        ).toEqual({
          mode: "replay",
          requestId: requestIdA,
          selection: selectionA,
        });

        // Definite retryable failure uses a new requestId with the original captured selection.
        expect(
          resolveThreadTaskRetryAction({
            ready: true,
            capturedSelection: selectionA,
            feedback: {
              kind: "error",
              reason: "unavailable",
              retryable: true,
              selection: selectionA,
            },
            rowStop: null,
          }),
        ).toEqual({
          mode: "new-request",
          selection: selectionA,
        });

        // Definite stale refusal and unsupported outcomes are not retryable.
        expect(
          resolveThreadTaskRetryAction({
            ready: true,
            capturedSelection: selectionA,
            feedback: {
              kind: "receipt",
              receipt: threadTaskStopReceiptFixtures.history.receipts[0]!,
              selection: selectionA,
            },
            rowStop: {
              operationId: threadTaskStopReceiptFixtures.history.receipts[0]!.operationId,
              outcome: { state: "refused", reason: "stale_generation" },
            },
            rowSelection: selectionA,
          }),
        ).toBeNull();
        expect(
          resolveThreadTaskRetryAction({
            ready: true,
            capturedSelection: selectionA,
            feedback: null,
            rowStop: {
              operationId: requestIdA,
              outcome: { state: "unsupported", reason: "provider_unsupported" },
            },
            rowSelection: selectionA,
          }),
        ).toBeNull();

        // Reconnect on the same route and grants MUST NOT auto-replay; the ambiguous request stays visible as unknown.
        const session2 = makeSession(
          { repositoryIdentity: false, threadTasksV1: true, threadTaskActionsV1: true },
          {
            directFrames: local.frames,
            applyThreadTaskAction: (input) => {
              replayedInputs.push(input);
              return Deferred.succeed(replayDone, undefined).pipe(
                Effect.as({ version: 1 as const, receipt: confirmedReceipt }),
              );
            },
          },
        );
        yield* SubscriptionRef.set(sessionRef, Option.some(session2));
        registry.set(
          socketSessions(local.owner.environmentId),
          AsyncResult.success({ socket: session2, session: authorizedSession }),
        );
        yield* awaitAtom(
          registry,
          directAtom,
          (state) => state.sync.kind === "ready" && state.connectionId !== state1.connectionId,
        );
        const access2 = registry.get(atoms.readAccessAtom(local.owner.environmentId));
        expect(access2.accessKey).not.toBe(access1.accessKey);
        expect(replayedInputs).toEqual([]);
        expect(registry.get(pendingStore.feedbackAtom(keyA, access2.accessKey))).toEqual({
          kind: "unknown",
          operationId: requestIdA,
        });

        // If the reconnected cut contains the receipt for an ambiguous requestId, reconcile read-only without re-sending.
        const existingReceiptId = threadTaskStopReceiptFixtures.history.receipts[0]!.operationId;
        const selectionB = {
          kind: "row" as const,
          action: "removeQueued" as const,
          locator: { kind: "run" as const, runId: RunId.make("run-queued-b") },
          expectedGeneration: "b".repeat(64),
        };
        const keyB = threadTaskSelectionPendingKey(
          local.owner.environmentId,
          local.owner.threadId,
          selectionB,
        );
        const ticketB = pendingStore.begin(registry, keyB, { authorityKey: access2.accessKey })!;
        pendingStore.finish(registry, ticketB, {
          kind: "ambiguous",
          request: {
            environmentId: local.owner.environmentId,
            threadId: local.owner.threadId,
            selection: selectionB,
            requestId: existingReceiptId,
            authorityKey: access2.accessKey,
          },
          reason: "unavailable",
        });
        replayedInputs.length = 0;
        const session3 = makeSession(
          { repositoryIdentity: false, threadTasksV1: true, threadTaskActionsV1: true },
          {
            directFrames: local.frames,
            applyThreadTaskAction: (input) => {
              replayedInputs.push(input);
              return Effect.succeed({ version: 1 as const, receipt: confirmedReceipt });
            },
          },
        );
        yield* SubscriptionRef.set(sessionRef, Option.some(session3));
        registry.set(
          socketSessions(local.owner.environmentId),
          AsyncResult.success({ socket: session3, session: authorizedSession }),
        );
        const reconciledFromCut = yield* awaitAtom(
          registry,
          pendingStore.feedbackAtom(keyB),
          (feedback) => feedback === null,
        );
        expect(reconciledFromCut).toBeNull();
        expect(registry.get(directAtom).cut?.receipts.has(existingReceiptId)).toBe(true);
        expect(replayedInputs).toEqual([]);

        unmount();
      }),
  );

  it("batches at most 16 canonical live locators from visible retained rows", () => {
    const items = Array.from({ length: 40 }, (_, i) => ({
      id: `sub-${String(i).padStart(2, "0")}`,
      active: i % 2 === 0,
    }));
    const toLocator = (item: (typeof items)[number]) =>
      item.active ? ({ kind: "subagent" as const, taskId: NodeId.make(item.id) } as const) : null;

    // Initial window (visibleIds === null) caps to 16 active locators.
    const initial = selectVisibleThreadTaskLocators(items, null, (item) => item.id, toLocator);
    expect(initial).toHaveLength(16);

    // Explicit visible window of 25 items (many active) still caps to 16 and includes only visible rows.
    const visibleIds = new Set(items.slice(10, 35).map((item) => item.id));
    const visible = selectVisibleThreadTaskLocators(
      items,
      visibleIds,
      (item) => item.id,
      toLocator,
    );
    expect(visible.length).toBeLessThanOrEqual(16);
    expect(visible.length).toBe(13); // even indices in [10..34]: 10,12,...,34 -> 13 items
    expect(
      visible.every((locator) => locator.kind === "subagent" && visibleIds.has(locator.taskId)),
    ).toBe(true);
  });

  it("classifies all-zero receipts as empty and resolves the newest receipt revision from the live cut", () => {
    const base = threadTaskStopReceiptFixtures.history.receipts[0]!;
    const emptyReceipt = {
      ...base,
      totals: {
        accepted: 0,
        outstanding: 0,
        confirmed: 0,
        ended: 0,
        refused: 0,
        unsupported: 0,
        failed: 0,
      },
    };
    expect(classifyThreadTaskStopSummary(emptyReceipt)).toBe("empty");

    const newer = {
      ...base,
      revision: base.revision + 1,
      settled: true,
      totals: { ...emptyReceipt.totals, confirmed: 2 },
    };
    const receipts = new Map([[base.operationId, newer]]);
    expect(resolveLatestThreadTaskReceipt(receipts, base)).toBe(newer);
    expect(resolveLatestThreadTaskReceipt(new Map(), base)).toBe(base);
  });

  function makeAuthSession(input: {
    readonly authenticated?: boolean;
    readonly permissions: ReadonlyArray<
      typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope
    >;
    readonly teamHostProfile?: "viewer" | "trusted-operator";
  }): AuthSessionState {
    return {
      authenticated: input.authenticated ?? true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: [],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "t3",
      },
      sessionMethod: "bearer-access-token",
      scopes: [...input.permissions],
      permissions: [...input.permissions],
      ...(input.teamHostProfile === undefined
        ? {}
        : {
            teamHost: {
              enrollmentId: TeamHostEnrollmentId.make("enroll-1"),
              profile: input.teamHostProfile,
            },
          }),
    };
  }

  function makePreparedBearer(
    environmentId: EnvironmentId,
    connectionId = "conn-1",
  ): PreparedConnection {
    return {
      environmentId,
      label: "Test",
      httpBaseUrl: `https://${connectionId}.example.test`,
      socketUrl: `wss://${connectionId}.example.test/ws`,
      httpAuthorization: null,
      target: new BearerConnectionTarget({
        environmentId,
        label: "Test",
        connectionId,
      }),
    };
  }

  function makePreparedTeamHost(input: {
    readonly environmentId: EnvironmentId;
    readonly profile: "viewer" | "trusted-operator";
    readonly origin?: string;
  }): PreparedConnection {
    return teamHostPrepared(
      teamHostTarget({
        environmentId: input.environmentId,
        profile: input.profile,
        ...(input.origin === undefined ? {} : { origin: input.origin }),
      }),
    );
  }

  function makeScopedAccessRuntime(options: {
    readonly initialPrepared?: PreparedConnection;
    readonly applyThreadTaskAction?: NonNullable<
      Parameters<typeof makeSession>[1]
    >["applyThreadTaskAction"];
    readonly onDirectSubscribe: (
      payload: unknown,
      call: number,
    ) => Stream.Stream<ThreadTasksFrameV1, unknown>;
    readonly getThreadTaskStop?: (
      input: unknown,
    ) => Effect.Effect<
      ThreadTaskStopPageV1,
      ThreadTasksError | RpcClientError.RpcClientError | Error
    >;
  }) {
    return Effect.gen(function* () {
      let directCalls = 0;
      const makeScopedSession = (
        capabilities: ServerConfig["environment"]["capabilities"] = {
          repositoryIdentity: false,
          threadTasksV1: true,
          threadTaskActionsV1: true,
          peerThreadTasksRelayV1: true,
        },
      ) =>
        makeSession(capabilities, {
          directStream: (payload) => {
            directCalls += 1;
            return options.onDirectSubscribe(payload, directCalls);
          },
          ...(options.getThreadTaskStop ? { getThreadTaskStop: options.getThreadTaskStop } : {}),
          ...(options.applyThreadTaskAction
            ? { applyThreadTaskAction: options.applyThreadTaskAction }
            : {}),
        });

      const initialSocket = makeScopedSession();
      const initialPrepared =
        options.initialPrepared ?? makePreparedBearer(local.owner.environmentId);
      const sessionRef = yield* SubscriptionRef.make(Option.some(initialSocket));
      const preparedRef = yield* SubscriptionRef.make(Option.some(initialPrepared));
      const stateRef = yield* SubscriptionRef.make({
        phase: "connected" as const,
        lastFailure: null,
        reconnectAttempts: 0,
        nextRetryAt: null,
      });
      const supervisor = {
        target: initialPrepared.target,
        session: sessionRef,
        prepared: preparedRef,
        state: stateRef,
      } as unknown as EnvironmentSupervisor["Service"];

      const socketSessions = Atom.family((_env: EnvironmentId) =>
        Atom.make<AsyncResult.AsyncResult<ThreadTasksSocketSessionState, unknown>>(
          AsyncResult.initial(),
        ),
      );
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      registry.mount(socketSessions(local.owner.environmentId));
      registry.set(
        socketSessions(local.owner.environmentId),
        AsyncResult.success({
          socket: initialSocket,
          session: makeAuthSession({
            permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
          }),
        }),
      );

      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(Clock.Clock, yield* Clock.Clock),
          Layer.succeed(EnvironmentRegistry, {
            followStream: <A, E, R>(_id: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
              stream.pipe(Stream.provideService(EnvironmentSupervisor, supervisor)),
            run: <A, E, R>(_id: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
              effect.pipe(Effect.provideService(EnvironmentSupervisor, supervisor)),
          } as unknown as EnvironmentRegistry["Service"]),
        ),
      );

      const atoms = createThreadTasksEnvironmentAtoms(runtime, {
        socketSessionStateAtom: socketSessions,
      });

      /** What the lease of a shared environment turns into once its socket is up. */
      const setTeamSession = (
        profile: "viewer" | "trusted-operator",
        socket: RpcSession = initialSocket,
      ) =>
        registry.set(
          socketSessions(local.owner.environmentId),
          AsyncResult.success({
            socket,
            session: makeAuthSession({
              permissions: [...TEAM_HOST_PERMISSIONS[profile]],
              teamHostProfile: profile,
            }),
          }),
        );

      return {
        registry,
        atoms,
        setTeamSession,
        socketSessions,
        sessionRef,
        preparedRef,
        initialSocket,
        makeScopedSession,
        getDirectCalls: () => directCalls,
      };
    });
  }

  it.effect("rejects a ready cut from the previous session and an unscoped retained action", () =>
    Effect.gen(function* () {
      const nextCut = yield* Deferred.make<void>();
      const action = vi.fn(() =>
        Effect.succeed({
          version: 1 as const,
          receipt: threadTaskStopReceiptFixtures.history.receipts[0]!,
        }),
      );
      const h = yield* makeScopedAccessRuntime({
        initialPrepared: makePreparedTeamHost({
          environmentId: local.owner.environmentId,
          profile: "trusted-operator",
        }),
        onDirectSubscribe: (_payload, count) =>
          (count === 1
            ? Stream.empty
            : Stream.fromEffect(Deferred.await(nextCut)).pipe(Stream.drain)
          ).pipe(Stream.concat(Stream.fromIterable(local.frames)), Stream.concat(Stream.never)),
        applyThreadTaskAction: action,
      });
      const direct = h.atoms.directTasksAtom(local.owner);
      const accessAtom = h.atoms.readAccessAtom(local.owner.environmentId);
      h.registry.mount(direct);
      const a = yield* awaitAtom(h.registry, direct, (state) => state.sync.kind === "ready");
      const accessA = h.registry.get(accessAtom).accessKey;
      const replacement = h.makeScopedSession();
      const published = yield* Deferred.make<ThreadTasksState>();
      const stopWatching = h.registry.subscribe(accessAtom, (access) => {
        if (access.accessKey !== null && access.accessKey !== accessA) {
          Deferred.doneUnsafe(published, Effect.succeed(h.registry.get(direct)));
        }
      });
      yield* Effect.addFinalizer(() => Effect.sync(stopWatching));
      yield* SubscriptionRef.set(h.sessionRef, Option.some(replacement));
      h.setTeamSession("trusted-operator", replacement);
      const b = yield* Deferred.await(published);
      expect(b.sync.kind).toBe("ready");
      expect(b.cut).toBe(a.cut);
      const selected = selectThreadTaskAction(b, keys.held)!;
      expect(selected.expectedAccessKey).toBe(accessA);
      expect(selectThreadTasks(b).stopAllAction?.expectedAccessKey).toBe(accessA);
      const input = {
        registry: h.registry,
        pendingStore: createThreadTaskPendingStore(),
        ...selected,
        accessSnapshotAtom: h.atoms.accessSnapshotAtom(local.owner.environmentId),
        createRequestId: () => ThreadTaskRequestId.make("99999999-1111-4111-8111-111111111111"),
        run: async (
          payload: Parameters<Parameters<typeof executeThreadTaskAction>[0]["run"]>[0],
          session: RpcSession,
        ) => {
          const result = await runAtomCommand(
            h.registry,
            h.atoms.applyAction,
            {
              environmentId: local.owner.environmentId,
              input: { ...payload, session },
            },
            { reportFailure: false },
          );
          return result._tag === "Success" ? result : { _tag: "Failure" as const, error: result };
        },
      };
      const panel = yield* Effect.promise(() => executeThreadTaskAction(input));
      const retainedInput = { ...input };
      Reflect.deleteProperty(retainedInput, "expectedAccessKey");
      const retained = yield* Effect.promise(() => executeThreadTaskAction(retainedInput));
      expect(action).toHaveBeenCalledTimes(0);
      expect([panel.kind, retained.kind]).toEqual(["discarded", "discarded"]);
      yield* Deferred.succeed(nextCut, undefined);
      yield* awaitAtom(
        h.registry,
        direct,
        (state) => state.sync.kind === "ready" && state.cut !== a.cut,
      );
    }),
  );

  it.effect(
    "discards old cuts on role/grant change or revocation, keeps stale cuts across same-session reconnect and SWR, and rejects mismatched fetchReceiptPage access",
    () =>
      Effect.gen(function* () {
        const reconnectGate = yield* Deferred.make<void>();
        const viewerGate = yield* Deferred.make<void>();
        const attempt2Started = yield* Deferred.make<void>();
        const attempt3Started = yield* Deferred.make<void>();
        const h = yield* makeScopedAccessRuntime({
          onDirectSubscribe: (_payload, call) => {
            if (call === 1) {
              return Stream.fromIterable(fixtures.teamHost.frames).pipe(
                Stream.concat(Stream.never),
              );
            }
            if (call === 2) {
              return Stream.fromEffect(
                Deferred.succeed(attempt2Started, undefined).pipe(
                  Effect.andThen(Deferred.await(reconnectGate)),
                ),
              ).pipe(
                Stream.drain,
                Stream.concat(Stream.fromIterable(fixtures.teamHost.frames)),
                Stream.concat(Stream.never),
              );
            }
            return Stream.fromEffect(
              Deferred.succeed(attempt3Started, undefined).pipe(
                Effect.andThen(Deferred.await(viewerGate)),
              ),
            ).pipe(
              Stream.drain,
              Stream.concat(Stream.fromIterable(fixtures.teamHostViewer.frames)),
              Stream.concat(Stream.never),
            );
          },
        });

        const atom = h.atoms.directTasksAtom(local.owner);
        const readAccessAtom = h.atoms.readAccessAtom(local.owner.environmentId);
        h.registry.mount(atom);
        h.registry.mount(readAccessAtom);

        const initial = yield* awaitAtom(
          h.registry,
          atom,
          (state) => state.sync.kind === "ready" && state.cut !== null,
        );
        expect(selectThreadTaskAction(initial, keys.held)).not.toBeNull();
        expect(h.getDirectCalls()).toBe(1);
        const initialAccess = h.registry.get(readAccessAtom);
        expect(initialAccess.readable).toBe(true);
        expect(initialAccess.actionsSupported).toBe(true);

        // Same-session SWR revalidation does not tear down or reopen the stream.
        h.registry.set(
          h.socketSessions(local.owner.environmentId),
          AsyncResult.waiting(
            AsyncResult.success({
              socket: h.initialSocket,
              session: makeAuthSession({
                permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
              }),
            }),
          ),
        );
        expect(h.getDirectCalls()).toBe(1);
        expect(h.registry.get(atom).sync.kind).toBe("ready");

        // Same-session disconnect retains stale cut with actions suspended.
        yield* SubscriptionRef.set(h.sessionRef, Option.none());
        const offline = yield* awaitAtom(
          h.registry,
          atom,
          (state) => state.sync.kind === "unavailable" && state.sync.reason === "offline",
        );
        expect(offline.cut).not.toBeNull();
        expect(selectThreadTasks(offline).stale).toBe(true);
        expect(selectThreadTaskAction(offline, keys.held)).toBeNull();

        // Reconnect with the SAME grant retains stale cut while loading, then commits ready.
        const socket2 = h.makeScopedSession();
        yield* SubscriptionRef.set(h.sessionRef, Option.some(socket2));
        h.registry.set(
          h.socketSessions(local.owner.environmentId),
          AsyncResult.success({
            socket: socket2,
            session: makeAuthSession({
              permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            }),
          }),
        );
        yield* Deferred.await(attempt2Started);
        const reloading = yield* awaitAtom(
          h.registry,
          atom,
          (state) => state.sync.kind === "loading",
        );
        expect(h.getDirectCalls()).toBe(2);
        expect(reloading.cut).not.toBeNull();
        expect(selectThreadTaskAction(reloading, keys.held)).toBeNull();

        yield* Deferred.succeed(reconnectGate, undefined);
        yield* awaitAtom(h.registry, atom, (state) => state.sync.kind === "ready");

        // Downgrade from operator -> viewer on same socket immediately discards old operator cut.
        h.registry.set(
          h.socketSessions(local.owner.environmentId),
          AsyncResult.success({
            socket: socket2,
            session: makeAuthSession({
              permissions: [AuthOrchestrationReadScope],
              teamHostProfile: "viewer",
            }),
          }),
        );
        yield* Deferred.await(attempt3Started);
        const afterDowngrade = yield* awaitAtom(
          h.registry,
          atom,
          (state) => state.sync.kind === "loading" && state.cut === null,
        );
        expect(h.getDirectCalls()).toBe(3);
        expect(afterDowngrade.cut).toBeNull();
        expect(selectThreadTaskAction(afterDowngrade, keys.held)).toBeNull();

        // fetchReceiptPage rejects the stale operator accessKey after downgrade.
        const stalePageResult = yield* Effect.promise(() =>
          h.atoms.fetchReceiptPage(h.registry, {
            environmentId: local.owner.environmentId,
            input: { threadId: local.owner.threadId, page: { kind: "history" } },
            expectedAccessKey: initialAccess.accessKey,
          }),
        );
        expect(AsyncResult.isFailure(stalePageResult)).toBe(true);

        yield* Deferred.succeed(viewerGate, undefined);
        const viewerReady = yield* awaitAtom(
          h.registry,
          atom,
          (state) => state.sync.kind === "ready",
        );
        expect(selectThreadTaskAction(viewerReady, keys.held)).toBeNull();

        // Revoke read permission: immediately discards viewer cut and marks permission_denied.
        h.registry.set(
          h.socketSessions(local.owner.environmentId),
          AsyncResult.success({
            socket: socket2,
            rejection: new EnvironmentAuthorizationError({
              requiredScope: AuthOrchestrationReadScope,
              message: "Revoked",
            }),
          }),
        );
        const denied = yield* awaitAtom(
          h.registry,
          atom,
          (state) => state.sync.kind === "unavailable" && state.sync.reason === "permission_denied",
        );
        expect(denied.cut).toBeNull();
        expect(h.getDirectCalls()).toBe(3);
        expect(h.registry.get(readAccessAtom).readable).toBe(false);

        // Grant restored: opens fresh stream and recovers from permission_denied.
        h.registry.set(
          h.socketSessions(local.owner.environmentId),
          AsyncResult.success({
            socket: socket2,
            session: makeAuthSession({
              permissions: [AuthOrchestrationReadScope],
              teamHostProfile: "viewer",
            }),
          }),
        );
        const recovered = yield* awaitAtom(
          h.registry,
          atom,
          (state) => state.sync.kind === "ready",
        );
        expect(h.getDirectCalls()).toBe(4);
        expect(recovered.cut).not.toBeNull();
      }),
  );

  it.effect("discards old cut when TeamHost lease downgrades from trusted-operator to viewer", () =>
    Effect.gen(function* () {
      const viewerGate = yield* Deferred.make<void>();
      const viewerAttemptStarted = yield* Deferred.make<void>();
      const h = yield* makeScopedAccessRuntime({
        onDirectSubscribe: (_payload, call) =>
          call === 1
            ? Stream.fromIterable(fixtures.teamHost.frames).pipe(Stream.concat(Stream.never))
            : Stream.fromEffect(
                Deferred.succeed(viewerAttemptStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(viewerGate)),
                ),
              ).pipe(
                Stream.drain,
                Stream.concat(Stream.fromIterable(fixtures.teamHostViewer.frames)),
                Stream.concat(Stream.never),
              ),
      });

      yield* SubscriptionRef.set(
        h.preparedRef,
        Option.some(
          makePreparedTeamHost({
            environmentId: local.owner.environmentId,
            profile: "trusted-operator",
          }),
        ),
      );

      h.setTeamSession("trusted-operator");
      const atom = h.atoms.directTasksAtom(local.owner);
      h.registry.mount(atom);
      const opState = yield* awaitAtom(h.registry, atom, (state) => state.sync.kind === "ready");
      expect(selectThreadTaskAction(opState, keys.held)).not.toBeNull();

      yield* SubscriptionRef.set(
        h.preparedRef,
        Option.some(
          makePreparedTeamHost({
            environmentId: local.owner.environmentId,
            profile: "viewer",
          }),
        ),
      );
      h.setTeamSession("viewer");
      yield* Deferred.await(viewerAttemptStarted);
      const loadingViewer = yield* awaitAtom(
        h.registry,
        atom,
        (state) => state.sync.kind === "loading" && state.cut === null,
      );
      expect(h.getDirectCalls()).toBe(2);
      expect(loadingViewer.cut).toBeNull();

      yield* Deferred.succeed(viewerGate, undefined);
      const viewerState = yield* awaitAtom(
        h.registry,
        atom,
        (state) => state.sync.kind === "ready",
      );
      expect(selectThreadTaskAction(viewerState, keys.held)).toBeNull();
    }),
  );

  it.effect(
    "isolates direct-cut reuse per thread so opening direct Tasks on another thread never wakes unrelated targeted readers",
    () =>
      Effect.gen(function* () {
        const h = yield* makeScopedAccessRuntime({
          onDirectSubscribe: (payload) =>
            Stream.fromIterable(
              typeof payload === "object" && payload !== null && "targets" in payload
                ? fixtures.targeted.frames
                : local.frames,
            ).pipe(Stream.concat(Stream.never)),
        });
        const threadA = ThreadId.make("thread-a");
        const threadB = ThreadId.make("thread-b");

        const readAccess = h.atoms.readAccessAtom(local.owner.environmentId);
        const unmountAccess = h.registry.mount(readAccess);
        const access = yield* awaitAtom(h.registry, readAccess, (a) => a.readable);
        const targetedA = h.atoms.targetedTasksAtom({
          environmentId: local.owner.environmentId,
          threadId: threadA,
          targets: [{ kind: "run", runId: RunId.make("run-a") }],
        });
        const unmountA = h.registry.mount(targetedA);
        const readyA = yield* awaitAtom(
          h.registry,
          targetedA,
          (state) => state.sync.kind === "ready",
        );
        const settledA = yield* Effect.promise(() =>
          h.atoms.fetchReceiptPage(h.registry, {
            environmentId: local.owner.environmentId,
            expectedAccessKey: access.accessKey,
            input: { threadId: threadA, page: { kind: "history" } },
          }),
        );
        expect(settledA._tag).toBe("Success");
        const baselineA = h.registry.get(targetedA);

        const observedA: Array<ThreadTasksState> = [];
        const unsubscribeA = h.registry.subscribe(targetedA, (next) => {
          observedA.push(next);
        });

        const directB = h.atoms.directTasksAtom({
          environmentId: local.owner.environmentId,
          threadId: threadB,
        });
        const unmountB = h.registry.mount(directB);
        yield* awaitAtom(h.registry, directB, (state) => state.sync.kind === "ready");
        unmountB();

        expect(observedA).toEqual([]);
        expect(h.registry.get(targetedA)).toBe(baselineA);
        expect(baselineA.sync.kind).toBe("ready");
        expect(readyA.sync.kind).toBe("ready");
        unsubscribeA();
        unmountA();
        unmountAccess();
      }),
  );

  it.effect(
    "fences late write completions across read denial and blocks automatic replay after route or identity change with all readers closed",
    () =>
      Effect.gen(function* () {
        const pendingStore = createThreadTaskPendingStore();
        const replayedCalls: Array<{ readonly input: unknown; readonly socket: RpcSession }> = [];
        const actionId = ThreadTaskRequestId.make("55555555-5555-4555-8555-555555555554");
        const settledReceipt = {
          ...threadTaskStopReceiptFixtures.history.receipts[0]!,
          operationId: actionId,
          selectionKind: "row" as const,
          settled: true,
        };

        const makeRouteRuntime = (
          initialStream?: NonNullable<Parameters<typeof makeSession>[1]>["directStream"],
        ) =>
          Effect.gen(function* () {
            const makeSocket = (
              frames: ReadonlyArray<ThreadTasksFrameV1> = local.frames,
              directStream?: NonNullable<Parameters<typeof makeSession>[1]>["directStream"],
            ) => {
              const socket = makeSession(
                {
                  repositoryIdentity: false,
                  threadTasksV1: true,
                  threadTaskActionsV1: true,
                },
                {
                  directFrames: frames,
                  ...(directStream === undefined ? {} : { directStream }),
                  applyThreadTaskAction: (input) => {
                    replayedCalls.push({ input, socket });
                    return Effect.succeed({ version: 1 as const, receipt: settledReceipt });
                  },
                },
              );
              return socket;
            };
            const initialSocket = makeSocket(local.frames, initialStream);
            const initialPrepared = makePreparedBearer(local.owner.environmentId, "conn-a");
            const sessionRef = yield* SubscriptionRef.make(Option.some(initialSocket));
            const preparedRef = yield* SubscriptionRef.make(Option.some(initialPrepared));
            const stateRef = yield* SubscriptionRef.make({
              phase: "connected" as const,
              lastFailure: null,
              reconnectAttempts: 0,
              nextRetryAt: null,
            });
            const supervisor = {
              target: initialPrepared.target,
              session: sessionRef,
              prepared: preparedRef,
              state: stateRef,
            } as unknown as EnvironmentSupervisor["Service"];
            const socketSessions = Atom.family((_env: EnvironmentId) =>
              Atom.make<AsyncResult.AsyncResult<ThreadTasksSocketSessionState, unknown>>(
                AsyncResult.initial(),
              ),
            );
            const registry = AtomRegistry.make();
            yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
            registry.mount(socketSessions(local.owner.environmentId));
            registry.set(
              socketSessions(local.owner.environmentId),
              AsyncResult.success({
                socket: initialSocket,
                session: makeAuthSession({
                  permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
                }),
              }),
            );
            const runtime = Atom.runtime(
              Layer.mergeAll(
                Layer.succeed(Clock.Clock, yield* Clock.Clock),
                Layer.succeed(EnvironmentRegistry, {
                  followStream: <A, E, R>(_id: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
                    stream.pipe(Stream.provideService(EnvironmentSupervisor, supervisor)),
                  run: <A, E, R>(_id: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
                    effect.pipe(Effect.provideService(EnvironmentSupervisor, supervisor)),
                } as unknown as EnvironmentRegistry["Service"]),
              ),
            );
            const atoms = createThreadTasksEnvironmentAtoms(runtime, {
              pendingStore,
              socketSessionStateAtom: socketSessions,
            });
            return {
              registry,
              atoms,
              socketSessions,
              sessionRef,
              preparedRef,
              initialSocket,
              makeSocket,
            };
          });

        // Case 1: Read denial arrives while a Stop write is in flight. Late reply must be dropped,
        // must not repopulate feedback, and must remain absent after read access is restored.
        const h1 = yield* makeRouteRuntime();
        const direct1 = h1.atoms.directTasksAtom(local.owner);
        const unmount1 = h1.registry.mount(direct1);
        const cut1 = yield* awaitAtom(h1.registry, direct1, (s) => s.sync.kind === "ready");
        const selection = selectThreadTaskAction(cut1, keys.held)!.selection;
        const pendingKey = threadTaskSelectionPendingKey(
          local.owner.environmentId,
          local.owner.threadId,
          selection,
        );
        let resolveWrite!: (value: {
          readonly _tag: "Success";
          readonly value: ApplyThreadTaskActionResultV1;
        }) => void;
        const inFlight = executeThreadTaskAction({
          registry: h1.registry,
          pendingStore,
          ...selectThreadTaskAction(cut1, keys.held)!,
          accessSnapshotAtom: h1.atoms.accessSnapshotAtom(local.owner.environmentId),
          createRequestId: () => actionId,
          run: () =>
            new Promise((resolve) => {
              resolveWrite = resolve;
            }),
        });
        expect(h1.registry.get(pendingStore.isPendingAtom(pendingKey))).toBe(true);

        // Revoke read access while write is still awaiting response.
        h1.registry.set(
          h1.socketSessions(local.owner.environmentId),
          AsyncResult.success({
            socket: h1.initialSocket,
            rejection: new EnvironmentAuthorizationError({
              requiredScope: AuthOrchestrationReadScope,
              message: "Revoked",
            }),
          }),
        );
        yield* awaitAtom(
          h1.registry,
          direct1,
          (s) => s.sync.kind === "unavailable" && s.sync.reason === "permission_denied",
        );
        expect(h1.registry.get(pendingStore.isPendingAtom(pendingKey))).toBe(false);
        expect(h1.registry.get(pendingStore.feedbackAtom(pendingKey))).toBeNull();

        // Late success from the pre-denial write arrives and must be discarded.
        resolveWrite({ _tag: "Success", value: { version: 1, receipt: settledReceipt } });
        const lateOutcome = yield* Effect.promise(() => inFlight);
        expect(lateOutcome.kind).toBe("discarded");
        expect(h1.registry.get(pendingStore.feedbackAtom(pendingKey))).toBeNull();

        // Restoring read access must still show no leaked feedback from the pre-denial write.
        h1.registry.set(
          h1.socketSessions(local.owner.environmentId),
          AsyncResult.success({
            socket: h1.initialSocket,
            session: makeAuthSession({
              permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            }),
          }),
        );
        yield* awaitAtom(h1.registry, direct1, (s) => s.sync.kind === "ready");
        expect(h1.registry.get(pendingStore.feedbackAtom(pendingKey))).toBeNull();
        unmount1();

        const waitAtomRemoved = (reg: AtomRegistry.AtomRegistry, targetAtom: Atom.Atom<unknown>) =>
          Effect.gen(function* () {
            const removed = yield* Deferred.make<void>();
            const previous = reg.onNodeRemoved;
            reg.onNodeRemoved = (node) => {
              previous?.(node);
              if (node.atom === targetAtom) {
                Deferred.doneUnsafe(removed, Effect.void);
              }
            };
            return removed;
          });

        const bearer = (connectionId: string, credential = "test-bearer-a") => ({
          ...makePreparedBearer(local.owner.environmentId, connectionId),
          httpAuthorization: { _tag: "Bearer" as const, token: credential },
        });
        const team = () =>
          makePreparedTeamHost({
            environmentId: local.owner.environmentId,
            profile: "trusted-operator",
          });
        const relay = () => ({
          ...bearer("relay"),
          target: new RelayConnectionTarget({
            environmentId: local.owner.environmentId,
            label: "Test relay",
          }),
        });
        for (const [label, initial, replacement] of [
          ["same address", bearer("conn-a"), bearer("conn-a", "test-bearer-b")],
          ["different saved route", bearer("conn-a"), bearer("conn-b")],
          ["relay reconnect", relay(), relay()],
          ["Team Host lease", team(), team()],
        ] as const) {
          const h = yield* makeRouteRuntime();
          yield* SubscriptionRef.set(h.preparedRef, Option.some(initial));
          const direct = h.atoms.directTasksAtom(local.owner);
          const close = h.registry.mount(direct);
          const ready = yield* awaitAtom(h.registry, direct, (s) => s.sync.kind === "ready");
          const captured = selectThreadTaskAction(ready, keys.held)!;
          const ambiguous = yield* Effect.promise(() =>
            executeThreadTaskAction({
              registry: h.registry,
              pendingStore,
              ...captured,
              accessSnapshotAtom: h.atoms.accessSnapshotAtom(local.owner.environmentId),
              createRequestId: () => actionId,
              run: async () => ({ _tag: "Interrupted" }),
            }),
          );
          expect(ambiguous.kind).toBe("ambiguous");
          const removed = yield* waitAtomRemoved(h.registry, direct);
          close();
          yield* Deferred.await(removed);

          const publishReceipt = yield* Deferred.make<void>();
          const receiptFrames = local.frames.map((frame) =>
            frame.kind === "rows"
              ? {
                  ...frame,
                  revision: 2,
                  entries: [
                    ...frame.entries,
                    { kind: "receipt" as const, receipt: settledReceipt },
                  ],
                }
              : { ...frame, revision: 2 },
          );
          const socket = h.makeSocket(local.frames, () =>
            Stream.fromIterable(local.frames).pipe(
              Stream.concat(Stream.fromEffect(Deferred.await(publishReceipt)).pipe(Stream.drain)),
              Stream.concat(Stream.fromIterable(receiptFrames)),
              Stream.concat(Stream.never),
            ),
          );
          yield* SubscriptionRef.set(h.preparedRef, Option.some(replacement));
          yield* SubscriptionRef.set(h.sessionRef, Option.some(socket));
          h.registry.set(
            h.socketSessions(local.owner.environmentId),
            AsyncResult.success({
              socket,
              session: makeAuthSession({
                permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
              }),
            }),
          );

          const reopen = h.registry.mount(direct);
          const next = yield* awaitAtom(h.registry, direct, (s) => s.sync.kind === "ready");
          const accessKey = h.registry.get(
            h.atoms.readAccessAtom(local.owner.environmentId),
          ).accessKey;
          expect(accessKey).not.toBe(captured.expectedAccessKey);
          const page = yield* Effect.promise(() =>
            h.atoms.fetchReceiptPage(h.registry, {
              environmentId: local.owner.environmentId,
              expectedAccessKey: accessKey,
              input: { threadId: local.owner.threadId, page: { kind: "history" } },
            }),
          );
          expect(page._tag).toBe("Success");
          expect(replayedCalls).toEqual([]);
          const feedback = h.registry.get(pendingStore.feedbackAtom(pendingKey, accessKey));
          expect.soft(feedback, label).toEqual({ kind: "unknown", operationId: actionId });
          expect
            .soft(
              resolveThreadTaskRetryAction({ ready: true, capturedSelection: selection, feedback }),
              label,
            )
            .toBeNull();
          expect.soft(h.registry.get(pendingStore.feedbackAtom(pendingKey)), label).toMatchObject({
            request: { authorityKey: captured.expectedAccessKey },
          });

          yield* Deferred.succeed(publishReceipt, undefined);
          yield* awaitAtom(h.registry, direct, (s) => s.cut?.receipts.has(actionId) === true);
          expect(h.registry.get(pendingStore.feedbackAtom(pendingKey, accessKey))).toBeNull();
          expect(replayedCalls).toEqual([]);
          expect(next.cut?.receipts.has(actionId)).toBe(false);
          reopen();
        }

        const peerSourceKey = ThreadTaskKey.make("e".repeat(64));
        const peerRowKey = ThreadTaskKey.make("f".repeat(64));
        const locator = { kind: "subagent" as const, taskId: NodeId.make("remote-sub-p3") };
        const peerRow = {
          key: peerRowKey,
          kind: "delegate",
          subagent: locator,
          status: "running",
          sourceKey: peerSourceKey,
          control: {
            kind: "row",
            action: "interruptRemoteDelegatedTurn",
            locator,
            expectedGeneration: "d".repeat(64),
          },
        } satisfies ThreadTasksRowV1;
        const peerSource = {
          key: peerSourceKey,
          kind: "peer",
          label: "Peer",
          availability: "complete",
        } as const;
        const initialPeerHeader = {
          version: 1 as const,
          epoch: "77bb8d32-2168-4ce6-9d8a-0cb4c502d50e",
          revision: 1,
        };
        const peerFrames = yield* Queue.unbounded<ThreadTasksFrameV1>();
        yield* Queue.offerAll(peerFrames, [
          { ...initialPeerHeader, kind: "reset", ownerAvailability: "complete", totalCount: 1 },
          {
            ...initialPeerHeader,
            kind: "rows",
            index: 0,
            entries: [
              { kind: "source", source: peerSource },
              { kind: "row", row: peerRow },
            ],
          },
          { ...initialPeerHeader, kind: "ready", totalCount: 1, finalChunkIndex: 0 },
        ]);
        const hPeer = yield* makeRouteRuntime(() => Stream.fromQueue(peerFrames));
        const directPeer = hPeer.atoms.directTasksAtom(local.owner);
        const unmountPeer = hPeer.registry.mount(directPeer);
        const peerState = yield* awaitAtom(
          hPeer.registry,
          directPeer,
          (s) => s.sync.kind === "ready",
        );
        expect(peerState.cut?.sources.get(peerSourceKey)?.availability).toBe("complete");
        const peerAction = selectThreadTaskAction(peerState, peerRowKey)!;
        const peerKey = threadTaskSelectionPendingKey(
          local.owner.environmentId,
          local.owner.threadId,
          peerAction.selection,
        );
        const peerOutcome = yield* Effect.promise(() =>
          executeThreadTaskAction({
            registry: hPeer.registry,
            pendingStore,
            ...peerAction,
            sourceKey: peerSourceKey,
            accessSnapshotAtom: hPeer.atoms.accessSnapshotAtom(local.owner.environmentId),
            createRequestId: () => actionId,
            run: async () => ({ _tag: "Interrupted" }),
          }),
        );
        expect(peerOutcome.kind).toBe("ambiguous");
        const revokedHeader = { ...initialPeerHeader, revision: 2 };
        yield* Queue.offerAll(peerFrames, [
          {
            ...revokedHeader,
            kind: "patch",
            baseRevision: 1,
            index: 0,
            upserts: [
              { kind: "source", source: { ...peerSource, availability: "permission_denied" } },
            ],
            removes: [],
          },
          { ...revokedHeader, kind: "ready", totalCount: 1, finalChunkIndex: 0 },
        ]);
        const revoked = yield* awaitAtom(
          hPeer.registry,
          directPeer,
          (s) => s.sync.kind === "ready" && s.cut?.revision === 2,
        );
        expect(revoked.connectionId).toBe(peerState.connectionId);
        expect(revoked.cut?.accessKey).toBe(peerAction.expectedAccessKey);
        expect(selectThreadTaskAction(revoked, peerRowKey)).toBeNull();
        const peerPage = yield* Effect.promise(() =>
          hPeer.atoms.fetchReceiptPage(hPeer.registry, {
            environmentId: local.owner.environmentId,
            expectedAccessKey: peerAction.expectedAccessKey,
            input: { threadId: local.owner.threadId, page: { kind: "history" } },
          }),
        );
        expect(peerPage._tag).toBe("Success");
        expect(replayedCalls).toEqual([]);
        expect(hPeer.registry.get(pendingStore.feedbackAtom(peerKey))).toBeNull();
        unmountPeer();

        // Case 4: Write in flight via accessSnapshotAtom with all drawers closed when read denial arrives.
        const h4 = yield* makeRouteRuntime();
        const direct4 = h4.atoms.directTasksAtom(local.owner);
        const unmount4 = h4.registry.mount(direct4);
        const cut4 = yield* awaitAtom(h4.registry, direct4, (s) => s.sync.kind === "ready");
        let resolveClosedWrite!: (value: {
          readonly _tag: "Success";
          readonly value: ApplyThreadTaskActionResultV1;
        }) => void;
        const closedInFlight = executeThreadTaskAction({
          registry: h4.registry,
          pendingStore,
          ...selectThreadTaskAction(cut4, keys.held)!,
          accessSnapshotAtom: h4.atoms.accessSnapshotAtom(local.owner.environmentId),
          createRequestId: () => actionId,
          run: () =>
            new Promise((resolve) => {
              resolveClosedWrite = resolve;
            }),
        });
        const direct4Removed = yield* waitAtomRemoved(h4.registry, direct4);
        unmount4();
        yield* Deferred.await(direct4Removed);
        h4.registry.set(
          h4.socketSessions(local.owner.environmentId),
          AsyncResult.success({
            socket: h4.initialSocket,
            rejection: new EnvironmentAuthorizationError({
              requiredScope: AuthOrchestrationReadScope,
              message: "Denied while closed",
            }),
          }),
        );
        resolveClosedWrite({ _tag: "Success", value: { version: 1, receipt: settledReceipt } });
        const closedOutcome = yield* Effect.promise(() => closedInFlight);
        expect(closedOutcome.kind).toBe("discarded");
        expect(h4.registry.get(pendingStore.feedbackAtom(pendingKey))).toBeNull();

        // Case 5: When route/identity cannot be established (unverified session), reconnect MUST NOT
        // auto-replay; the ambiguous outcome stays visible so the person can press again.
        const unverifiedReplays: Array<unknown> = [];
        const unverifiedStore = createThreadTaskPendingStore();
        const h5 = yield* makeTestRuntime(
          { repositoryIdentity: false, threadTasksV1: true, threadTaskActionsV1: true },
          {
            directFrames: local.frames,
            pendingStore: unverifiedStore,
          },
        );
        const direct5 = h5.atoms.directTasksAtom(local.owner);
        const unmount5 = h5.registry.mount(direct5);
        const state5 = yield* awaitAtom(h5.registry, direct5, (s) => s.sync.kind === "ready");
        const unverifiedAccess = h5.registry.get(
          h5.atoms.readAccessAtom(local.owner.environmentId),
        );
        expect(unverifiedAccess.readable).toBe(true);
        const unverifiedAmb = yield* Effect.promise(() =>
          executeThreadTaskAction({
            registry: h5.registry,
            pendingStore: unverifiedStore,
            ...selectThreadTaskAction(state5, keys.held)!,
            accessSnapshotAtom: h5.atoms.accessSnapshotAtom(local.owner.environmentId),
            createRequestId: () => actionId,
            run: async () => ({ _tag: "Interrupted" }),
          }),
        );
        expect(unverifiedAmb.kind).toBe("ambiguous");
        const socket5b = makeSession(
          { repositoryIdentity: false, threadTasksV1: true, threadTaskActionsV1: true },
          {
            directFrames: local.frames,
            applyThreadTaskAction: (input) => {
              unverifiedReplays.push(input);
              return Effect.succeed({ version: 1 as const, receipt: settledReceipt });
            },
          },
        );
        yield* SubscriptionRef.set(h5.sessionRef, Option.some(socket5b));
        yield* awaitAtom(
          h5.registry,
          direct5,
          (s) => s.sync.kind === "ready" && s.connectionId !== state5.connectionId,
        );
        expect(unverifiedReplays).toEqual([]);
        expect(h5.registry.get(unverifiedStore.feedbackAtom(pendingKey))?.kind).toBe("ambiguous");
        unmount5();
      }),
  );

  it("binds manual retry strictly to matching typed outcome and a ready cut (P2-1)", () => {
    const localState = reduceThreadTasksFixture(fixtures.local);
    const queuedRow = selectThreadTasks(localState).rows.find(
      (row) => row.kind === "queue" && row.control.kind === "row",
    );
    if (!queuedRow || queuedRow.control.kind !== "row") {
      throw new Error("expected actionable queued row");
    }
    const selectionA = queuedRow.control;
    const selectionB = {
      ...selectionA,
      expectedGeneration: "b".repeat(64),
    };
    const opA = "11111111-1111-4111-8111-111111111111" as ThreadTaskRequestId;
    const opB = "22222222-2222-4222-8222-222222222222" as ThreadTaskRequestId;
    const failedReceipt = {
      ...threadTaskStopReceiptFixtures.history.receipts[0]!,
      operationId: opA,
      selectionKind: "row" as const,
      totals: {
        accepted: 0,
        outstanding: 0,
        confirmed: 0,
        ended: 0,
        refused: 0,
        unsupported: 0,
        failed: 1,
      },
    };
    // 1. A failed count alone without typed retryable target evidence MUST NOT offer retry.
    expect(
      resolveThreadTaskRetryAction({
        ready: true,
        capturedSelection: selectionA,
        feedback: { kind: "receipt", receipt: failedReceipt, selection: selectionA },
        rowStop: null,
        rowSelection: selectionA,
        receiptTargets: null,
      }),
    ).toBeNull();

    // 2. A non-retryable failed target MUST NOT offer retry.
    expect(
      resolveThreadTaskRetryAction({
        ready: true,
        capturedSelection: selectionA,
        feedback: { kind: "receipt", receipt: failedReceipt, selection: selectionA },
        rowStop: null,
        rowSelection: selectionA,
        receiptTargets: [
          {
            ordinal: 0,
            rowKey: queuedRow.key,
            action: selectionA.action,
            expectedGeneration: selectionA.expectedGeneration,
            outcome: { state: "failed", reason: "execution_failed", retryable: false },
          },
        ],
      }),
    ).toBeNull();

    // 3. A matching retryable failed target DOES offer a fresh-UUID retry for selectionA.
    expect(
      resolveThreadTaskRetryAction({
        ready: true,
        capturedSelection: selectionA,
        feedback: { kind: "receipt", receipt: failedReceipt, selection: selectionA },
        rowStop: null,
        rowSelection: selectionA,
        receiptTargets: [
          {
            ordinal: 0,
            rowKey: queuedRow.key,
            action: selectionA.action,
            expectedGeneration: selectionA.expectedGeneration,
            outcome: { state: "failed", reason: "execution_failed", retryable: true },
          },
        ],
      }),
    ).toEqual({ mode: "new-request", selection: selectionA });

    // 4. Generation B's retryable row.stop (opB) MUST NOT be combined with captured submission A (opA).
    expect(
      resolveThreadTaskRetryAction({
        ready: true,
        capturedSelection: selectionA,
        feedback: { kind: "receipt", receipt: failedReceipt, selection: selectionA },
        rowStop: {
          operationId: opB,
          outcome: { state: "failed", reason: "execution_failed", retryable: true },
        },
        rowSelection: selectionB,
        receiptTargets: null,
      }),
    ).toBeNull();

    // 5. Partial transfer / warm gap (ready: false) suspends manual retry for ambiguous, error, and row outcomes.
    expect(
      resolveThreadTaskRetryAction({
        ready: false,
        capturedSelection: selectionA,
        feedback: {
          kind: "ambiguous",
          request: {
            environmentId: fixtures.local.owner.environmentId,
            threadId: fixtures.local.owner.threadId,
            selection: selectionA,
            requestId: opA,
          },
          reason: "unavailable",
        },
        rowStop: null,
        rowSelection: selectionA,
      }),
    ).toBeNull();
    expect(
      resolveThreadTaskRetryAction({
        ready: false,
        capturedSelection: selectionA,
        feedback: {
          kind: "error",
          reason: "unavailable",
          retryable: true,
          selection: selectionA,
        },
        rowStop: null,
        rowSelection: selectionA,
      }),
    ).toBeNull();
  });

  it("matches receipt outcomes strictly by operationId, revision, and current authority (P2-2)", async () => {
    const localState = reduceThreadTasksFixture(fixtures.local);
    const queuedRow = selectThreadTasks(localState).rows.find(
      (row) => row.kind === "queue" && row.control.kind === "row",
    );
    if (!queuedRow || queuedRow.control.kind !== "row") throw new Error("expected queued row");
    const queuedControl = queuedRow.control;
    const opOld = "11111111-1111-4111-8111-111111111111" as ThreadTaskRequestId;
    const opNew = "22222222-2222-4222-8222-222222222222" as ThreadTaskRequestId;
    const receiptRev2 = {
      ...threadTaskStopReceiptFixtures.history.receipts[0]!,
      operationId: opNew,
      revision: 2,
      selectionKind: "row" as const,
      totals: {
        accepted: 0,
        outstanding: 0,
        confirmed: 0,
        ended: 0,
        refused: 1,
        unsupported: 0,
        failed: 0,
      },
    };
    const rowWithOldStop: ThreadTasksRowV1 = {
      ...queuedRow,
      stop: {
        operationId: opOld,
        outcome: { state: "confirmed", disposition: "held" },
      },
    };

    // 1. Mismatched row.stop.operationId is ignored; stale target page revision < receipt.revision is rejected.
    const targetsPage = threadTaskStopReceiptFixtures.targets;
    const operationId = targetsPage.operationId;
    const revision = targetsPage.revision;
    expect(selectThreadTaskTargetPage(targetsPage, operationId, revision + 1, "next")).toBeNull();
    expect(selectThreadTaskTargetPage(targetsPage, operationId, revision, "next")).toEqual({
      kind: "page",
      page: targetsPage,
    });
    expect(selectThreadTaskTargetPage(targetsPage, operationId, revision - 1, "next")).toEqual({
      kind: "restart",
      revision,
    });
    expect(selectThreadTaskTargetPage(targetsPage, operationId, revision - 1)).toEqual({
      kind: "page",
      page: targetsPage,
    });

    const staleResult = await resolveThreadTaskReceiptOutcome({
      receipt: receiptRev2,
      row: rowWithOldStop,
      selection: queuedControl,
      isAuthorityCurrent: () => true,
      fetchTargets: async () => ({
        _tag: "Success",
        value: {
          version: 1,
          kind: "targets",
          operationId: opNew,
          revision: 1,
          targets: [
            {
              ordinal: 0,
              rowKey: queuedRow.key,
              action: queuedControl.action,
              expectedGeneration: queuedControl.expectedGeneration,
              outcome: { state: "refused", reason: "stale_generation" },
            },
          ],
        },
      }),
    });
    expect(staleResult).toEqual({ kind: "none" });

    // 2. Matching operationId and revision >= receipt.revision resolves the typed target outcome.
    const matchedResult = await resolveThreadTaskReceiptOutcome({
      receipt: receiptRev2,
      row: rowWithOldStop,
      selection: queuedControl,
      isAuthorityCurrent: () => true,
      fetchTargets: async () => ({
        _tag: "Success",
        value: {
          version: 1,
          kind: "targets",
          operationId: opNew,
          revision: 2,
          targets: [
            {
              ordinal: 0,
              rowKey: queuedRow.key,
              action: queuedControl.action,
              expectedGeneration: queuedControl.expectedGeneration,
              outcome: { state: "refused", reason: "stale_generation" },
            },
          ],
        },
      }),
    });
    expect(matchedResult.kind).toBe("outcome");
    if (matchedResult.kind === "outcome") {
      expect(matchedResult.outcome).toEqual({ state: "refused", reason: "stale_generation" });
    }

    // 3. Authority drop during fetch discards the outcome.
    let current = true;
    const discardedResult = await resolveThreadTaskReceiptOutcome({
      receipt: receiptRev2,
      row: null,
      selection: queuedControl,
      isAuthorityCurrent: () => current,
      fetchTargets: async () => {
        current = false;
        return {
          _tag: "Success",
          value: {
            version: 1,
            kind: "targets",
            operationId: opNew,
            revision: 2,
            targets: [
              {
                ordinal: 0,
                rowKey: queuedRow.key,
                action: queuedControl.action,
                expectedGeneration: queuedControl.expectedGeneration,
                outcome: { state: "refused", reason: "stale_generation" },
              },
            ],
          },
        };
      },
    });
    expect(discardedResult).toEqual({ kind: "discarded" });
  });

  it.effect(
    "bounds retained settled feedback after readers close and indexes ambiguous recovery by authority and thread (P2-5)",
    () =>
      Effect.gen(function* () {
        const pendingStore = createThreadTaskPendingStore();
        const threadA = local.owner.threadId;
        const threadB = ThreadId.make("thread-b-unrelated");
        const envA = local.owner.environmentId;
        const replayed: Array<ThreadTaskRequestId> = [];
        const replayDone = yield* Deferred.make<void>();
        const ambiguousIdA = ThreadTaskRequestId.make("aaaaaaaa-1111-4111-8111-111111111111");
        const baseReceipt = threadTaskStopReceiptFixtures.history.receipts[0]!;

        const { registry, atoms } = yield* makeTestRuntime(
          { repositoryIdentity: false, threadTasksV1: true, threadTaskActionsV1: true },
          {
            pendingStore,
            directStream: (input) => {
              const targetThread =
                typeof input === "object" && input !== null && "threadId" in input
                  ? input.threadId
                  : threadA;
              const frames = targetThread === threadB ? fixtures.idle.frames : local.frames;
              return Stream.fromIterable(frames).pipe(Stream.concat(Stream.never));
            },
            applyThreadTaskAction: (input) => {
              replayed.push((input as { requestId: ThreadTaskRequestId }).requestId);
              return Deferred.succeed(replayDone, undefined).pipe(
                Effect.as({
                  version: 1 as const,
                  receipt: {
                    ...baseReceipt,
                    operationId: (input as { requestId: ThreadTaskRequestId }).requestId,
                    selectionKind: "row" as const,
                    settled: true,
                  },
                }),
              );
            },
          },
        );

        const directA = atoms.directTasksAtom({ environmentId: envA, threadId: threadA });
        const unmountA = registry.mount(directA);
        yield* awaitAtom(registry, directA, (state) => state.sync.kind === "ready");
        const accessA = registry.get(atoms.readAccessAtom(envA));
        expect(accessA.accessKey).not.toBeNull();
        const authKey = accessA.accessKey!;

        // Record an active ambiguous operation and an unsettled (in-progress) receipt on Thread A.
        const ambiguousSelection = {
          kind: "row" as const,
          action: "removeQueued" as const,
          locator: { kind: "run" as const, runId: RunId.make("run-ambiguous") },
          expectedGeneration: "f".repeat(64),
        };
        const ambiguousKey = threadTaskSelectionPendingKey(envA, threadA, ambiguousSelection);
        const ambTicket = pendingStore.begin(registry, ambiguousKey, { authorityKey: authKey })!;
        pendingStore.finish(registry, ambTicket, {
          kind: "ambiguous",
          request: {
            environmentId: envA,
            threadId: threadA,
            selection: ambiguousSelection,
            requestId: ambiguousIdA,
            authorityKey: authKey,
          },
          reason: "unavailable",
        });

        const unsettledSelection = {
          kind: "all" as const,
          actionSetStamp: "e".repeat(64),
        };
        const unsettledKey = threadTaskSelectionPendingKey(envA, threadA, unsettledSelection);
        const unsettledTicket = pendingStore.begin(registry, unsettledKey, {
          authorityKey: authKey,
        })!;
        pendingStore.finish(registry, unsettledTicket, {
          kind: "receipt",
          receipt: {
            ...baseReceipt,
            operationId: ThreadTaskRequestId.make("eeeeeeee-1111-4111-8111-111111111111"),
            settled: false,
          },
          selection: unsettledSelection,
        });

        // Stop 100 distinct generations and Stop all stamps in the same stable session.
        const settledKeys: string[] = [];
        for (let i = 0; i < 100; i += 1) {
          const gen = i.toString(16).padStart(64, "0");
          const selection =
            i % 2 === 0
              ? {
                  kind: "row" as const,
                  action: "removeQueued" as const,
                  locator: { kind: "run" as const, runId: RunId.make(`run-${i}`) },
                  expectedGeneration: gen,
                }
              : {
                  kind: "all" as const,
                  actionSetStamp: gen,
                };
          const key = threadTaskSelectionPendingKey(envA, threadA, selection);
          settledKeys.push(key);
          const ticket = pendingStore.begin(registry, key, { authorityKey: authKey })!;
          if (i % 5 === 0) {
            pendingStore.finish(registry, ticket, {
              kind: "error",
              reason: "unavailable",
              retryable: true,
              selection,
            });
          } else {
            pendingStore.finish(registry, ticket, {
              kind: "receipt",
              receipt: {
                ...baseReceipt,
                operationId: ThreadTaskRequestId.make(
                  `${i.toString(16).padStart(8, "0")}-2222-4222-8222-222222222222`,
                ),
                settled: true,
              },
              selection,
            });
          }
        }

        // Close all readers; retained settled feedback must be strictly bounded while active/outstanding remain.
        unmountA();
        const retainedSettledCount = settledKeys.filter(
          (key) => registry.get(pendingStore.feedbackAtom(key, authKey)) !== null,
        ).length;
        expect(retainedSettledCount).toBeLessThanOrEqual(32);
        expect(retainedSettledCount).toBeGreaterThan(0);
        // Oldest settled entries were evicted; most recent settled entries stay retained.
        expect(registry.get(pendingStore.feedbackAtom(settledKeys[0]!, authKey))).toBeNull();
        expect(registry.get(pendingStore.feedbackAtom(settledKeys[99]!, authKey))).not.toBeNull();
        // Active ambiguous entry is retained ahead of non-ambiguous entries; stale unsettled receipt stays within the cap.
        expect(registry.get(pendingStore.feedbackAtom(ambiguousKey, authKey))?.kind).toBe(
          "ambiguous",
        );
        expect(registry.get(pendingStore.feedbackAtom(unsettledKey, authKey))).toBeNull();

        // Steady-state authority sync does not scan feedbackByKeyAtom.
        pendingStore.syncAuthority(registry, envA, authKey);
        let feedbackMapReads = 0;
        const wrappedRegistry = {
          ...registry,
          get: <A>(atom: Atom.Atom<A>): A => {
            if (atom.label?.[0] === "thread-tasks:feedback-by-key") {
              feedbackMapReads += 1;
            }
            return registry.get(atom);
          },
          set: registry.set.bind(registry),
        } as unknown as AtomRegistry.AtomRegistry;

        pendingStore.syncAuthority(wrappedRegistry, envA, authKey);
        expect(feedbackMapReads).toBe(0);

        // Mounting unrelated Thread B reaches ready without disturbing Thread A's ambiguous feedback.
        const directB = atoms.directTasksAtom({ environmentId: envA, threadId: threadB });
        const unmountB = registry.mount(directB);
        yield* awaitAtom(registry, directB, (state) => state.sync.kind === "ready");
        expect(replayed).toEqual([]);
        expect(registry.get(pendingStore.feedbackAtom(ambiguousKey, authKey))?.kind).toBe(
          "ambiguous",
        );
        unmountB();

        // Inserting a stale-authority entry marks the environment dirty so syncAuthority sweeps it.
        const staleKey = threadTaskSelectionPendingKey(envA, threadA, {
          kind: "all",
          actionSetStamp: "d".repeat(64),
        });
        const staleTicket = pendingStore.begin(registry, staleKey, { authorityKey: "stale-auth" })!;
        pendingStore.finish(registry, staleTicket, { kind: "error", reason: "unavailable" });
        pendingStore.syncAuthority(registry, envA, authKey);
        expect(registry.get(pendingStore.feedbackAtom(staleKey))).toBeNull();
      }),
  );

  it.effect("keeps an authorized guarded command pinned when its socket is replaced", () =>
    Effect.gen(function* () {
      const requestId = ThreadTaskRequestId.make("99999999-1111-4111-8111-111111111111");
      const receipt = {
        ...threadTaskStopReceiptFixtures.history.receipts[0]!,
        operationId: requestId,
        selectionKind: "row" as const,
      };
      const applied = () => Effect.succeed({ version: 1 as const, receipt });
      const writeA = vi.fn(applied);
      const writeB = vi.fn(applied);
      const team = () =>
        makePreparedTeamHost({
          environmentId: local.owner.environmentId,
          profile: "trusted-operator",
        });
      const h = yield* makeScopedAccessRuntime({
        initialPrepared: team(),
        onDirectSubscribe: () =>
          Stream.fromIterable(local.frames).pipe(Stream.concat(Stream.never)),
        applyThreadTaskAction: writeA,
      });
      const direct = h.atoms.directTasksAtom(local.owner);
      const close = h.registry.mount(direct);
      const cutA = yield* awaitAtom(h.registry, direct, (s) => s.sync.kind === "ready");
      const selection = selectThreadTaskAction(cutA, keys.held)!.selection;
      const run = () =>
        runAtomCommand(
          h.registry,
          h.atoms.applyAction,
          {
            environmentId: local.owner.environmentId,
            input: {
              threadId: local.owner.threadId,
              requestId,
              selection,
              session: h.initialSocket,
            },
          },
          { reportFailure: false },
        );

      const authorized = yield* Effect.promise(run);
      expect(authorized._tag).toBe("Success");
      expect(writeA).toHaveBeenCalledTimes(1);

      const replacement = makeSession(
        { repositoryIdentity: false, threadTasksV1: true, threadTaskActionsV1: true },
        { directFrames: local.frames, applyThreadTaskAction: writeB },
      );
      yield* SubscriptionRef.set(h.preparedRef, Option.some(team()));
      yield* SubscriptionRef.set(h.sessionRef, Option.some(replacement));
      h.setTeamSession("trusted-operator", replacement);
      yield* awaitAtom(
        h.registry,
        direct,
        (s) => s.sync.kind === "ready" && s.cut?.accessKey !== cutA.cut?.accessKey,
      );
      const stale = yield* Effect.promise(run);
      expect(writeA).toHaveBeenCalledTimes(1);
      expect(writeB).not.toHaveBeenCalled();
      expect(stale._tag).toBe("Failure");
      close();
    }),
  );

  it.effect(
    "admits writes only on ready matching access and fences read denial and peer revocation",
    () =>
      Effect.gen(function* () {
        const pendingStore = createThreadTaskPendingStore();
        const actionId = ThreadTaskRequestId.make("99999999-1111-4111-8111-111111111111");
        const confirmedReceipt = {
          ...threadTaskStopReceiptFixtures.history.receipts[0]!,
          operationId: actionId,
          selectionKind: "row" as const,
          settled: true,
        };
        const rowSelection = {
          kind: "row" as const,
          action: "removeQueued" as const,
          locator: { kind: "run" as const, runId: RunId.make("run-r2-1") },
          expectedGeneration: "a".repeat(64),
        };

        // 1. Loading or offline access snapshots MUST NOT admit a write.
        for (const snapshot of [
          { kind: "loading" as const, routeKey: null },
          { kind: "offline" as const, routeKey: null },
        ]) {
          const loadingAtom = Atom.make(snapshot);
          const reg = AtomRegistry.make();
          let calls = 0;
          const out = yield* Effect.promise(() =>
            executeThreadTaskAction({
              registry: reg,
              pendingStore: createThreadTaskPendingStore(),
              ...local.owner,
              selection: rowSelection,
              expectedAccessKey: "fixture-session",
              accessSnapshotAtom: loadingAtom,
              createRequestId: () => actionId,
              run: async () => {
                calls += 1;
                return { _tag: "Success", value: { version: 1, receipt: confirmedReceipt } };
              },
            }),
          );
          reg.dispose();
          expect(calls).toBe(0);
          expect(out.kind).toBe("discarded");
        }

        // 2. Unexpected throw from run() finalizes the ticket so pending is never stuck.
        const throwReg = AtomRegistry.make();
        const throwStore = createThreadTaskPendingStore();
        const readySocket = makeSession(
          { repositoryIdentity: false, threadTasksV1: true, threadTaskActionsV1: true },
          { directFrames: local.frames },
        );
        const readyAtom = Atom.make({
          kind: "ready" as const,
          routeKey: "bearer:conn-a:https://route-a.invalid",
          grantKey: "bearer:conn-a:https://route-a.invalid:none:ordinary:p:r,o",
          accessKey: "bearer:conn-a:s1",
          socket: readySocket,
          actionsSupported: true,
        });
        const throwKey = threadTaskSelectionPendingKey(
          local.owner.environmentId,
          local.owner.threadId,
          rowSelection,
        );
        const thrown = yield* Effect.promise(() =>
          executeThreadTaskAction({
            registry: throwReg,
            pendingStore: throwStore,
            ...local.owner,
            selection: rowSelection,
            expectedAccessKey: throwReg.get(readyAtom).accessKey,
            accessSnapshotAtom: readyAtom,
            createRequestId: () => actionId,
            run: async () => {
              throw new Error("boom");
            },
          }).catch((err: unknown) => err),
        );
        expect(thrown).toBeInstanceOf(Error);
        expect(throwReg.get(throwStore.isPendingAtom(throwKey))).toBe(false);
        throwReg.dispose();

        // 3. Raw receiptPage query atom (used directly by mobile) discards a deferred page after same-socket read denial.
        const pageStarted = yield* Deferred.make<void>();
        const releasePage = yield* Deferred.make<void>();
        const pagingSocket = makeSession(
          { repositoryIdentity: false, threadTasksV1: true, threadTaskActionsV1: true },
          {
            directFrames: local.frames,
            getThreadTaskStop: () =>
              Deferred.succeed(pageStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releasePage)),
                Effect.as(threadTaskStopReceiptFixtures.targets),
              ),
          },
        );
        const preparedA = makePreparedBearer(local.owner.environmentId, "conn-a");
        const sessionRef = yield* SubscriptionRef.make(Option.some(pagingSocket));
        const preparedRef = yield* SubscriptionRef.make(Option.some(preparedA));
        const stateRef = yield* SubscriptionRef.make({
          phase: "connected" as const,
          lastFailure: null,
          reconnectAttempts: 0,
          nextRetryAt: null,
        });
        const supervisor = {
          target: preparedA.target,
          session: sessionRef,
          prepared: preparedRef,
          state: stateRef,
        } as unknown as EnvironmentSupervisor["Service"];
        const socketSessions = Atom.family((_env: EnvironmentId) =>
          Atom.make<AsyncResult.AsyncResult<ThreadTasksSocketSessionState, unknown>>(
            AsyncResult.initial(),
          ),
        );
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        registry.mount(socketSessions(local.owner.environmentId));
        registry.set(
          socketSessions(local.owner.environmentId),
          AsyncResult.success({
            socket: pagingSocket,
            session: makeAuthSession({
              permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            }),
          }),
        );
        const runtime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(Clock.Clock, yield* Clock.Clock),
            Layer.succeed(EnvironmentRegistry, {
              followStream: <A, E, R>(_id: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
                stream.pipe(Stream.provideService(EnvironmentSupervisor, supervisor)),
              run: <A, E, R>(_id: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
                effect.pipe(Effect.provideService(EnvironmentSupervisor, supervisor)),
            } as unknown as EnvironmentRegistry["Service"]),
          ),
        );
        const atoms = createThreadTasksEnvironmentAtoms(runtime, {
          pendingStore,
          socketSessionStateAtom: socketSessions,
        });
        const direct = atoms.directTasksAtom(local.owner);
        const unmountDirect = registry.mount(direct);
        const state1 = yield* awaitAtom(registry, direct, (s) => s.sync.kind === "ready");
        const access1 = registry.get(atoms.readAccessAtom(local.owner.environmentId));
        expect(access1.readable).toBe(true);
        const rawPagePromise = executeAtomQuery(
          registry,
          atoms.receiptPage({
            environmentId: local.owner.environmentId,
            authorityKey: access1.accessKey!,
            input: {
              threadId: local.owner.threadId,
              page: { kind: "targets", operationId: actionId },
            },
          }),
          { reportFailure: false },
        );
        yield* Deferred.await(pageStarted);
        registry.set(
          socketSessions(local.owner.environmentId),
          AsyncResult.success({
            socket: pagingSocket,
            rejection: new EnvironmentAuthorizationError({
              requiredScope: AuthOrchestrationReadScope,
              message: "Read revoked",
            }),
          }),
        );
        yield* awaitAtom(
          registry,
          atoms.readAccessAtom(local.owner.environmentId),
          (s) => !s.readable,
        );
        yield* Deferred.succeed(releasePage, undefined);
        const rawResult = yield* Effect.promise(() => rawPagePromise);
        expect(rawResult._tag).toBe("Failure");

        // Restore read access on the replacement session for the peer fence case.
        const replacementSocket = makeSession(
          { repositoryIdentity: false, threadTasksV1: true, threadTaskActionsV1: true },
          { directFrames: local.frames },
        );
        yield* SubscriptionRef.set(
          preparedRef,
          Option.some(makePreparedBearer(local.owner.environmentId, "conn-a")),
        );
        yield* SubscriptionRef.set(sessionRef, Option.some(replacementSocket));
        registry.set(
          socketSessions(local.owner.environmentId),
          AsyncResult.success({
            socket: replacementSocket,
            session: makeAuthSession({
              permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            }),
          }),
        );
        yield* awaitAtom(
          registry,
          direct,
          (s) => s.sync.kind === "ready" && s.connectionId !== state1.connectionId,
        );
        const access2 = yield* awaitAtom(
          registry,
          atoms.readAccessAtom(local.owner.environmentId),
          (s) => s.readable && s.accessKey !== access1.accessKey,
        );
        expect(access2.readable).toBe(true);
        expect(access2.accessKey).not.toBe(access1.accessKey);
        // 5. Revoking a peer source in a later cut fences pending tickets and feedback belonging to that source.
        const peerSourceKey = ThreadTaskKey.make("d".repeat(64));
        const peerSelection = {
          kind: "row" as const,
          action: "interruptRemoteDelegatedTurn" as const,
          locator: { kind: "subagent" as const, taskId: NodeId.make("remote-sub-1") },
          expectedGeneration: "c".repeat(64),
        };
        const peerPendingKey = threadTaskSelectionPendingKey(
          local.owner.environmentId,
          local.owner.threadId,
          peerSelection,
        );
        let resolvePeerWrite!: (value: {
          readonly _tag: "Success";
          readonly value: ApplyThreadTaskActionResultV1;
        }) => void;
        const peerInFlight = executeThreadTaskAction({
          registry,
          pendingStore,
          ...local.owner,
          selection: peerSelection,
          sourceKey: peerSourceKey,
          expectedAccessKey: access2.accessKey,
          accessSnapshotAtom: atoms.accessSnapshotAtom(local.owner.environmentId),
          createRequestId: () => actionId,
          run: () =>
            new Promise((resolve) => {
              resolvePeerWrite = resolve;
            }),
        });
        expect(registry.get(pendingStore.isPendingAtom(peerPendingKey, access2.accessKey))).toBe(
          true,
        );
        const revokedHeader = {
          version: 1 as const,
          epoch: "66bb8d32-2168-4ce6-9d8a-0cb4c502d50e",
          revision: 2,
        };
        const revokedPeerCut = reduceThreadTasksFixture({
          owner: local.owner,
          mode: "direct",
          frames: [
            { ...revokedHeader, kind: "reset", ownerAvailability: "complete", totalCount: 0 },
            {
              ...revokedHeader,
              kind: "rows",
              index: 0,
              entries: [
                {
                  kind: "source",
                  source: {
                    key: peerSourceKey,
                    kind: "peer",
                    label: "Peer env",
                    availability: "permission_denied",
                  },
                },
              ],
            },
            { ...revokedHeader, kind: "ready", totalCount: 0, finalChunkIndex: 0 },
          ],
        }).cut!;
        pendingStore.reconcileCut(
          registry,
          local.owner.environmentId,
          local.owner.threadId,
          revokedPeerCut,
        );
        expect(registry.get(pendingStore.isPendingAtom(peerPendingKey, access2.accessKey))).toBe(
          false,
        );
        resolvePeerWrite({ _tag: "Success", value: { version: 1, receipt: confirmedReceipt } });
        const peerOutcome = yield* Effect.promise(() => peerInFlight);
        expect(peerOutcome.kind).toBe("discarded");
        expect(
          registry.get(pendingStore.feedbackAtom(peerPendingKey, access2.accessKey)),
        ).toBeNull();
        unmountDirect();
      }),
  );

  it.effect(
    "reports stream exhaustion after retry budget, supports read-only manual refresh, and keeps terminal errors non-retryable (R2-2)",
    () =>
      Effect.gen(function* () {
        let directAttempts = 0;
        let applyCalls = 0;
        let recoverDirect = false;
        const { registry, atoms } = yield* makeTestRuntime(
          { repositoryIdentity: false, threadTasksV1: true, threadTaskActionsV1: true },
          {
            directStream: () => {
              directAttempts += 1;
              if (recoverDirect) {
                return Stream.fromIterable(local.frames).pipe(Stream.concat(Stream.never));
              }
              return Stream.fromIterable(local.frames);
            },
            applyThreadTaskAction: () => {
              applyCalls += 1;
              return Effect.succeed({
                version: 1 as const,
                receipt: threadTaskStopReceiptFixtures.history.receipts[0]!,
              });
            },
          },
        );
        const directAtom = atoms.directTasksAtom(local.owner);
        const exhaustedAtom = atoms.directStreamExhaustedAtom(local.owner);
        const unmountDirect = registry.mount(directAtom);
        const unmountExhausted = registry.mount(exhaustedAtom);

        yield* awaitAtom(registry, directAtom, (s) => s.sync.kind === "unavailable");
        expect(registry.get(exhaustedAtom)).toBe(false);
        for (let step = 0; step < 4; step += 1) {
          yield* TestClock.adjust("5 seconds");
        }
        yield* awaitAtom(registry, exhaustedAtom, (exhausted) => exhausted === true);
        expect(directAttempts).toBe(4);
        yield* TestClock.adjust("10 seconds");
        expect(directAttempts).toBe(4);

        recoverDirect = true;
        atoms.retryDirectTasks(registry, local.owner);
        yield* awaitAtom(registry, directAtom, (s) => s.sync.kind === "ready");
        expect(registry.get(exhaustedAtom)).toBe(false);
        expect(directAttempts).toBe(5);
        expect(applyCalls).toBe(0);

        unmountExhausted();
        unmountDirect();

        for (const { error, reason } of [
          {
            error: new EnvironmentAuthorizationError({
              requiredScope: AuthOrchestrationReadScope,
              message: "Denied",
            }),
            reason: "permission_denied",
          },
          { error: new ThreadTasksError({ reason: "thread_not_found" }), reason: "not_found" },
          { error: new ThreadTasksError({ reason: "incompatible" }), reason: "unsupported" },
        ] as const) {
          let deniedAttempts = 0;
          const deniedRuntime = yield* makeTestRuntime(
            { repositoryIdentity: false, threadTasksV1: true },
            {
              directStream: () => {
                deniedAttempts += 1;
                return Stream.fail(error);
              },
            },
          );
          const deniedAtom = deniedRuntime.atoms.directTasksAtom(local.owner);
          const deniedExhausted = deniedRuntime.atoms.directStreamExhaustedAtom(local.owner);
          const unmountDenied = deniedRuntime.registry.mount(deniedAtom);
          const unmountDeniedEx = deniedRuntime.registry.mount(deniedExhausted);
          const rejected = yield* awaitAtom(
            deniedRuntime.registry,
            deniedAtom,
            (s) => s.sync.kind === "unavailable" && s.sync.reason === reason,
          );
          expect(rejected.cut).toBeNull();
          expect(deniedRuntime.registry.get(deniedExhausted)).toBe(false);
          expect(deniedAttempts).toBe(1);
          deniedRuntime.atoms.retryDirectTasks(deniedRuntime.registry, local.owner);
          yield* TestClock.adjust(2_000);
          expect(deniedAttempts).toBe(1);
          expect(deniedRuntime.registry.get(deniedExhausted)).toBe(false);
          unmountDeniedEx();
          unmountDenied();
        }

        // Linked stream exhaustion on transient PeerLinkThreadReadError(unreachable) recovers on retryLinkedTasks.
        let linkedAttempts = 0;
        let recoverLinked = false;
        const linkedRuntime = yield* makeTestRuntime(
          { repositoryIdentity: false, peerThreadTasksRelayV1: true },
          {
            linkedStream: () => {
              linkedAttempts += 1;
              if (recoverLinked) {
                return Stream.fromIterable(fixtures.linked.frames).pipe(
                  Stream.concat(Stream.never),
                );
              }
              return Stream.fail(
                new PeerLinkThreadReadError({
                  reason: "unreachable",
                  label: "Studio",
                  message: "Peer offline",
                }),
              );
            },
          },
        );
        const linkedTarget = {
          viaEnvironmentId: local.owner.environmentId,
          ...fixtures.linked.owner,
        };
        const linkedAtom = linkedRuntime.atoms.linkedTasksAtom(linkedTarget);
        const linkedExhausted = linkedRuntime.atoms.linkedStreamExhaustedAtom(linkedTarget);
        const unmountLinked = linkedRuntime.registry.mount(linkedAtom);
        const unmountLinkedEx = linkedRuntime.registry.mount(linkedExhausted);
        yield* awaitAtom(linkedRuntime.registry, linkedAtom, (s) => s.sync.kind === "unavailable");
        for (let step = 0; step < 4; step += 1) {
          yield* TestClock.adjust("5 seconds");
        }
        yield* awaitAtom(linkedRuntime.registry, linkedExhausted, (ex) => ex === true);
        expect(linkedAttempts).toBe(4);
        recoverLinked = true;
        linkedRuntime.atoms.retryLinkedTasks(linkedRuntime.registry, linkedTarget);
        yield* awaitAtom(linkedRuntime.registry, linkedAtom, (s) => s.sync.kind === "ready");
        expect(linkedRuntime.registry.get(linkedExhausted)).toBe(false);
        expect(linkedAttempts).toBe(5);
        unmountLinkedEx();
        unmountLinked();
      }),
  );

  it.effect(
    "separates overlapping fetchReceiptPage queries by revision instead of sharing a stale unversioned call (R2-3)",
    () =>
      Effect.gen(function* () {
        const rev1Gate = yield* Deferred.make<void>();
        const rev1Started = yield* Deferred.make<void>();
        let rpcCalls = 0;
        const baseReceipt = threadTaskStopReceiptFixtures.history.receipts[0]!;
        const { registry, atoms } = yield* makeTestRuntime(
          { repositoryIdentity: false, threadTasksV1: true, threadTaskActionsV1: true },
          {
            directFrames: local.frames,
            getThreadTaskStop: () => {
              rpcCalls += 1;
              const call = rpcCalls;
              if (call === 1) {
                return Deferred.succeed(rev1Started, undefined).pipe(
                  Effect.andThen(Deferred.await(rev1Gate)),
                  Effect.as({
                    ...threadTaskStopReceiptFixtures.targets,
                    operationId: baseReceipt.operationId,
                    revision: 1,
                  }),
                );
              }
              return Effect.succeed({
                ...threadTaskStopReceiptFixtures.targets,
                operationId: baseReceipt.operationId,
                revision: 2,
              });
            },
          },
        );
        const direct = atoms.directTasksAtom(local.owner);
        const unmount = registry.mount(direct);
        yield* awaitAtom(registry, direct, (s) => s.sync.kind === "ready");
        const accessKey = registry.get(atoms.readAccessAtom(local.owner.environmentId)).accessKey!;

        const req = {
          threadId: local.owner.threadId,
          page: { kind: "targets" as const, operationId: baseReceipt.operationId },
        };
        const p1 = atoms.fetchReceiptPage(registry, {
          environmentId: local.owner.environmentId,
          input: req,
          expectedAccessKey: accessKey,
          revision: 1,
        });
        yield* Deferred.await(rev1Started);
        const r2 = yield* Effect.promise(() =>
          atoms.fetchReceiptPage(registry, {
            environmentId: local.owner.environmentId,
            input: req,
            expectedAccessKey: accessKey,
            revision: 2,
          }),
        );
        yield* Deferred.succeed(rev1Gate, undefined);
        const r1 = yield* Effect.promise(() => p1);

        expect(rpcCalls).toBe(2);
        expect(
          r1._tag === "Success" && r1.value.kind === "targets" ? r1.value.revision : null,
        ).toBe(1);
        expect(
          r2._tag === "Success" && r2.value.kind === "targets" ? r2.value.revision : null,
        ).toBe(2);
        unmount();
      }),
  );

  it.effect.each(["stream first", "reply first"] as const)(
    "clears local feedback in %s order and bounds retained entries after close",
    (order) =>
      Effect.gen(function* () {
        const pendingStore = createThreadTaskPendingStore();
        const opId = ThreadTaskRequestId.make("44444444-1111-4111-8111-111111111111");
        const baseReceipt = threadTaskStopReceiptFixtures.history.receipts[0]!;
        const settledReceipt = {
          ...baseReceipt,
          operationId: opId,
          selectionKind: "row" as const,
          settled: true,
          revision: 2,
          totals: {
            accepted: 0,
            outstanding: 0,
            confirmed: 1,
            ended: 0,
            refused: 0,
            unsupported: 0,
            failed: 0,
          },
        };
        const inProgressReceipt = {
          ...settledReceipt,
          settled: false,
          revision: 1,
          totals: {
            accepted: 1,
            outstanding: 0,
            confirmed: 0,
            ended: 0,
            refused: 0,
            unsupported: 0,
            failed: 0,
          },
        };
        const publishSettled = yield* Deferred.make<void>();
        const { registry, atoms } = yield* makeTestRuntime(
          { repositoryIdentity: false, threadTasksV1: true, threadTaskActionsV1: true },
          {
            pendingStore,
            directStream: () =>
              Stream.fromIterable(local.frames).pipe(
                Stream.concat(
                  Stream.fromEffect(Deferred.await(publishSettled)).pipe(
                    Stream.flatMap(() =>
                      Stream.fromIterable(
                        local.frames.map((frame) => {
                          const next = { ...frame, revision: frame.revision + 1 };
                          return next.kind === "rows"
                            ? {
                                ...next,
                                entries: [
                                  ...next.entries,
                                  { kind: "receipt" as const, receipt: settledReceipt },
                                ],
                              }
                            : next;
                        }),
                      ),
                    ),
                  ),
                ),
                Stream.concat(Stream.never),
              ),
          },
        );
        const direct = atoms.directTasksAtom(local.owner);
        const unmount = registry.mount(direct);
        const readyState = yield* awaitAtom(registry, direct, (s) => s.sync.kind === "ready");
        const accessKey = registry.get(atoms.readAccessAtom(local.owner.environmentId)).accessKey!;
        const queuedRow = Array.from(readyState.cut!.rows.values()).find(
          (row) => row.control.kind === "row",
        )!;
        const selection = selectThreadTaskAction(readyState, queuedRow.key)!.selection;
        const key = threadTaskSelectionPendingKey(
          local.owner.environmentId,
          local.owner.threadId,
          selection,
        );

        const reply = Promise.withResolvers<{
          readonly _tag: "Success";
          readonly value: ApplyThreadTaskActionResultV1;
        }>();
        const inFlight = executeThreadTaskAction({
          registry,
          pendingStore,
          ...selectThreadTaskAction(readyState, queuedRow.key)!,
          accessSnapshotAtom: atoms.accessSnapshotAtom(local.owner.environmentId),
          createRequestId: () => opId,
          run: () => reply.promise,
        });
        expect(registry.get(pendingStore.isPendingAtom(key, accessKey))).toBe(true);
        const publish = Effect.gen(function* () {
          yield* Deferred.succeed(publishSettled, undefined);
          yield* awaitAtom(registry, direct, (s) => s.cut?.receipts.get(opId)?.settled === true);
        });
        if (order === "stream first") yield* publish;

        reply.resolve({ _tag: "Success", value: { version: 1, receipt: inProgressReceipt } });
        const outcome = yield* Effect.promise(() => inFlight);
        expect(outcome).toMatchObject({ kind: "receipt", requestId: opId });
        if (order === "reply first") {
          expect(registry.get(pendingStore.feedbackAtom(key, accessKey))?.kind).toBe("receipt");
          yield* publish;
        }
        expect(registry.get(pendingStore.feedbackAtom(key, accessKey))).toBeNull();
        expect(registry.get(pendingStore.isPendingAtom(key, accessKey))).toBe(false);
        unmount();

        // With no reader open, inserting 40 unsettled (settled: false) receipts MUST stay bounded <= 32.
        const unsettledKeys: string[] = [];
        for (let i = 0; i < 40; i += 1) {
          const gen = (i + 10).toString(16).padStart(64, "0");
          const sel = { ...selection, expectedGeneration: gen };
          const k = threadTaskSelectionPendingKey(
            local.owner.environmentId,
            local.owner.threadId,
            sel,
          );
          unsettledKeys.push(k);
          const ticket = pendingStore.begin(registry, k, { authorityKey: accessKey })!;
          pendingStore.finish(registry, ticket, {
            kind: "receipt",
            receipt: {
              ...inProgressReceipt,
              operationId: ThreadTaskRequestId.make(
                `${i.toString(16).padStart(8, "0")}-4444-4444-8444-444444444444`,
              ),
              settled: false,
            },
            selection: sel,
          });
        }
        const retainedUnsettled = unsettledKeys.filter(
          (k) => registry.get(pendingStore.feedbackAtom(k, accessKey)) !== null,
        ).length;
        expect(retainedUnsettled).toBeLessThanOrEqual(32);
        expect(registry.get(pendingStore.feedbackAtom(unsettledKeys[0]!, accessKey))).toBeNull();
        expect(
          registry.get(pendingStore.feedbackAtom(unsettledKeys[39]!, accessKey)),
        ).not.toBeNull();
      }),
  );
});
