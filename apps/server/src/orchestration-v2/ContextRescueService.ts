import {
  ContextRescueError,
  ContextRescueMethod,
  EventId,
  ProviderThreadId,
  type ContextRescueCandidate,
  type ContextRescueDiscardInput,
  type ContextRescueDetails,
  type ContextRescueDetailsInput,
  type ContextRescuePreflight,
  type ContextRescuePreflightInput,
  type ContextRescueReceipt,
  type ContextRescueReason,
  type ContextRescueStartInput,
  type ContextRescueStatusInput,
  type OrchestrationV2DomainEvent,
  type ThreadId,
  type RunId,
  isOrchestrationV2WorkActive,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import type * as Adapter from "@t3tools/provider-core/server/ProviderAdapter";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import {
  contextRescueCancellationId,
  contextRescueDigest,
  contextRescueJsonDigest,
  contextRescueToken,
  rescuePayloadBytes,
  contextRescuePhaseBlocksQueue,
  type ContextRescuePlan,
  type ContextRescuePrincipal,
  type ContextRescueRecord,
  type ContextRescueVersionedRecord,
} from "./ContextRescueRecord.ts";
import { isActiveRun } from "./CommandPolicy.ts";
import * as ContextRescueStore from "./ContextRescueStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

type SeedResult = Adapter.ProviderContextRescueIssue<Adapter.ProviderContextRescueSeed>;

export class ContextRescueMethods extends Context.Service<
  ContextRescueMethods,
  {
    readonly plan: (input: {
      readonly source: Adapter.ProviderContextRescueSource;
      readonly proof: Adapter.ProviderContextRescueProof;
      readonly order: ContextRescuePreflight["order"];
      readonly generator?: ContextRescuePreflightInput["generator"];
    }) => Effect.Effect<ReadonlyArray<ContextRescuePlan>, ContextRescueError>;
    readonly prepare: (input: {
      readonly plan: ContextRescuePlan;
      readonly receiptId: string;
      readonly source: Adapter.ProviderContextRescueSource;
      readonly issue: <E>(
        issue: Effect.Effect<SeedResult, E>,
      ) => Effect.Effect<SeedResult, ContextRescueError>;
    }) => Effect.Effect<SeedResult, ContextRescueError>;
  }
>()("t3/orchestration-v2/ContextRescueService/ContextRescueMethods") {}

export interface ContextRescueAccess {
  readonly principal: ContextRescuePrincipal;
  readonly authorize: (
    threadId: ThreadId,
    operation: "read" | "operate" | "content",
  ) => Effect.Effect<boolean>;
}

export class ContextRescueAuthority extends Context.Service<
  ContextRescueAuthority,
  {
    readonly capture: (input: {
      readonly principal: ContextRescuePrincipal;
      readonly threadId: ThreadId;
    }) => Effect.Effect<ContextRescueRecord["acceptedAuthority"]>;
    readonly verify: (input: {
      readonly principal: ContextRescuePrincipal;
      readonly threadId: ThreadId;
      readonly acceptedAuthority: ContextRescueRecord["acceptedAuthority"];
      readonly stage: "private-read" | "issue" | "binding" | "delivery";
    }) => Effect.Effect<boolean>;
  }
>()("t3/orchestration-v2/ContextRescueService/ContextRescueAuthority") {}

const CUT_LIFETIME_MS = 60_000;
const PREPARATION_LIFETIME_MS = 180_000;
const MAX_CUTS = 64;
const MAX_CUT_BYTES = 18 * 1_048_576;
const MAX_RETAINED_CUT_BYTES = 64 * 1_048_576;
const MAX_TEXT_SEED_BYTES = 1_048_576;
const MAX_HISTORY_SEED_BYTES = 2 * 1_048_576;
// Snapcompact allows up to 4 x 1 MiB raw PNG frames (~5.59 MiB base64) plus 4 KiB sidecar and manifest framing.
const MAX_FRAMES_SEED_BYTES = 6 * 1_048_576;
const MAX_PLAN_METADATA_BYTES = 65_536;

const utf8Bytes = (value: string) => Buffer.byteLength(value, "utf8");

const planFitsBudget = (plan: ContextRescuePlan): boolean => {
  if (plan.inputText !== undefined && utf8Bytes(plan.inputText) > MAX_TEXT_SEED_BYTES) return false;
  if (plan.privateInput === undefined) return true;
  if (plan.candidate.method === "snapcompact") {
    return rescuePayloadBytes(plan.privateInput) <= MAX_FRAMES_SEED_BYTES;
  }
  if (typeof plan.privateInput === "string") {
    return utf8Bytes(plan.privateInput) <= MAX_TEXT_SEED_BYTES;
  }
  if (plan.candidate.method === "promotion") {
    return rescuePayloadBytes(plan.privateInput) <= MAX_HISTORY_SEED_BYTES;
  }
  return rescuePayloadBytes(plan.privateInput) <= MAX_TEXT_SEED_BYTES;
};

const seedFitsBudget = (seed: NonNullable<ContextRescueRecord["seed"]>): boolean => {
  switch (seed.format) {
    case "text":
      return typeof seed.payload === "string" && utf8Bytes(seed.payload) <= MAX_TEXT_SEED_BYTES;
    case "history":
      return rescuePayloadBytes(seed.payload) <= MAX_HISTORY_SEED_BYTES;
    case "frames":
      return rescuePayloadBytes(seed.payload) <= MAX_FRAMES_SEED_BYTES;
  }
};

const normalizeMethodPlans = (
  order: ReadonlyArray<ContextRescueCandidate["method"]>,
  methodPlans: ReadonlyArray<ContextRescuePlan>,
): ReadonlyArray<ContextRescuePlan> =>
  order.map((method) => {
    const plan = methodPlans.find(({ candidate }) => candidate.method === method);
    if (plan === undefined) return unavailable(method);
    if (rescuePayloadBytes(plan.candidate) > MAX_PLAN_METADATA_BYTES) {
      return unavailable(method, plan.candidate.reason ?? "seed-unavailable");
    }
    if (!planFitsBudget(plan)) {
      return {
        candidate: {
          ...plan.candidate,
          disposition: "unavailable",
          reason: plan.candidate.reason ?? "seed-unavailable",
          transfer: plan.candidate.transfer ?? "not-sent",
        },
      };
    }
    return plan;
  });

interface Cut {
  readonly input: ContextRescuePreflightInput;
  readonly principal: ContextRescuePrincipal;
  readonly sourceKey: string;
  readonly stopGeneration: number;
  readonly expiresAt: number;
  readonly plans: ReadonlyArray<ContextRescuePlan>;
}

const isContextRescueError = Schema.is(ContextRescueError);

const samePrincipal = (a: ContextRescuePrincipal, b: ContextRescuePrincipal) =>
  a.kind === b.kind && a.key === b.key;

const sameSelection = modelSelectionsEqual;

const unavailable = (
  method: ContextRescueCandidate["method"],
  reason: ContextRescueReason = "unsupported",
): ContextRescuePlan => ({
  candidate: { method, disposition: "unavailable", reason, transfer: "not-sent" },
});

const make = Effect.gen(function* () {
  const store = yield* ContextRescueStore.ContextRescueStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const adapters = yield* ProviderAdapterRegistryV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const methods = Option.getOrUndefined(yield* Effect.serviceOption(ContextRescueMethods));
  const authority = Option.getOrUndefined(yield* Effect.serviceOption(ContextRescueAuthority));
  const cuts = new Map<string, { readonly value: Cut; readonly bytes: number }>();
  let cutBytes = 0;
  const removeCut = (digest: string) => {
    const entry = cuts.get(digest);
    if (entry === undefined) return;
    cuts.delete(digest);
    cutBytes -= entry.bytes;
  };
  const checks = new Map<string, ContextRescueAccess["authorize"]>();

  const authorize = Effect.fn("ContextRescueService.authorize")(function* (
    access: ContextRescueAccess,
    threadId: ThreadId,
    operation: Parameters<ContextRescueAccess["authorize"]>[1],
  ) {
    if (!(yield* access.authorize(threadId, operation))) {
      return yield* new ContextRescueError({ threadId, reason: "forbidden" });
    }
  });

  // Guards run inside the SQLite write transaction and must not wait on the settings cache,
  // so every caller reads settings before its commit and passes them in.
  const snapshot = Effect.fn("ContextRescueService.snapshot")(function* (
    threadId: ThreadId,
    config: Effect.Success<typeof settings.getSettings>,
  ) {
    const projection = yield* projections.getThreadRecords(
      threadId,
      [
        "runs",
        "providerThreads",
        "providerSessions",
        "runtimeRequests",
        "subagents",
        "turnItems",
        "contextTransfers",
      ],
      {
        runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
        includeLatestExecutedRun: true,
        includeLatestRun: true,
        runtimeRequestStatuses: ["pending"],
        turnItemStatuses: ["pending", "running", "waiting"],
        turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
        contextTransferStatuses: ["pending"],
      },
    );
    const { thread, runs, runtimeRequests, subagents, turnItems, providerThreads } = projection;
    const providerThread = providerThreads.find((row) => row.id === thread.activeProviderThreadId);
    const providerSession = projection.providerSessions.find(
      (row) => row.id === providerThread?.providerSessionId,
    );
    const latest = runs.findLast((run) => run.status !== "queued");
    const enabled = resolveProjectProviderInstanceEnabled(
      config,
      thread.projectId,
      thread.providerInstanceId,
    );
    const blocker: ContextRescueReason | undefined =
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      providerThread?.nativeThreadRef?.nativeId == null ||
      providerThread.nativeThreadRef.strength !== "strong" ||
      providerThread.ownerNodeId !== null ||
      providerThread.appThreadId !== threadId ||
      providerThread.providerInstanceId !== thread.modelSelection.instanceId ||
      thread.lineage.relationshipToParent === "subagent"
        ? "source-unavailable"
        : !enabled
          ? "forbidden"
          : runs.some(isActiveRun) ||
              runs.some(
                (run) => run.status === "queued" && run.providerContinuation !== undefined,
              ) ||
              runtimeRequests.length > 0 ||
              subagents.some((task) => isOrchestrationV2WorkActive(task.status)) ||
              turnItems.length > 0 ||
              providerThreads.some((row) => (row.pendingBackgroundTasks?.length ?? 0) > 0) ||
              projection.contextTransfers.length > 0
            ? "busy"
            : undefined;
    const source =
      providerThread === undefined ? undefined : { thread, providerThread, providerSession };
    const projectionKey = contextRescueJsonDigest([
      thread.projectId,
      thread.worktreePath,
      thread.branch,
      thread.modelSelection,
      thread.runtimeMode,
      thread.interactionMode,
      thread.contextRescueOrderRevision,
      thread.contextRescueOrder,
      thread.activePromptSkills,
      thread.contextPolicyRevision,
      thread.limitRecovery,
      providerThread?.id,
      providerThread?.nativeThreadRef,
      providerThread?.nativeConversationHeadRef,
      providerSession?.id,
      providerSession?.status,
      providerSession?.createdAt,
      latest?.id,
      latest?.status,
      latest?.activeAttemptId,
      config.projectSettingsOverrides[thread.projectId],
    ]);
    return { ...projection, source, projectionKey, blocker };
  });

  const inspect = Effect.fn("ContextRescueService.inspect")(function* (
    view: Effect.Success<ReturnType<typeof snapshot>>,
    route: ContextRescuePreflightInput["route"],
  ) {
    if (view.blocker !== undefined || view.source === undefined) {
      return { blocked: view.blocker ?? ("source-unavailable" as const) };
    }
    const source = view.source;
    const instance = yield* adapters
      .get(source.providerThread.providerInstanceId)
      .pipe(Effect.option);
    const port = Option.getOrUndefined(instance)?.contextRescue;
    if (
      port === undefined ||
      (route === "fresh" ? port.fresh === undefined : port.native === undefined)
    ) {
      return { blocked: "unsupported" as const };
    }
    const proof = yield* port.inspect(source).pipe(Effect.orElseSucceed(() => undefined));
    if (proof?.idle !== true) return { blocked: "native-idleness-unknown" as const };
    const sourceKey = contextRescueJsonDigest([view.projectionKey, proof]);
    return { source, proof, sourceKey, port };
  });

  const asPublicError =
    (threadId: ThreadId) =>
    <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.mapError((error) =>
          isContextRescueError(error)
            ? error
            : new ContextRescueError({ threadId, reason: "source-unavailable" }),
        ),
      );

  const preflight = Effect.fn("ContextRescueService.preflight")(
    function* (input: ContextRescuePreflightInput, access: ContextRescueAccess) {
      const { threadId, route } = input;
      yield* authorize(access, threadId, "read");
      const view = yield* snapshot(threadId, yield* settings.getSettings);
      const order = view.thread.contextRescueOrder ?? ContextRescueMethod.literals;
      const control = yield* store.readThread(threadId);
      const active = yield* store.getCurrent(threadId);
      const inspection = yield* inspect(view, route);
      const agentAllowanceSpent = control.spentSequence > control.promptSequence;
      const operate = yield* access.authorize(threadId, "operate");
      const blocker =
        !operate ||
        (access.principal.kind === "agent" && (route === "native" || input.generator !== undefined))
          ? "forbidden"
          : access.principal.kind === "agent" && agentAllowanceSpent
            ? "agent-limit-reached"
            : active !== undefined &&
                (active.record.receipt.phase === "reserved" ||
                  active.record.receipt.phase === "preparing" ||
                  active.record.receipt.phase === "issuing" ||
                  active.record.receipt.phase === "claimed" ||
                  active.record.receipt.phase === "delivering" ||
                  active.record.receipt.phase === "prepared")
              ? "busy"
              : inspection.blocked;
      const methodPlans =
        inspection.source !== undefined &&
        blocker === undefined &&
        route === "fresh" &&
        methods !== undefined
          ? yield* methods.plan({
              source: inspection.source,
              proof: inspection.proof,
              order,
              generator: input.generator,
            })
          : [];
      let plans = route === "native" ? [] : normalizeMethodPlans(order, methodPlans);
      let unavailableReason: ContextRescueReason | undefined =
        blocker ??
        (route === "fresh" && !plans.some(({ candidate }) => candidate.disposition === "available")
          ? ("no-candidate" as const)
          : undefined);
      let cut: string | undefined;
      if (unavailableReason === undefined && inspection.sourceKey !== undefined) {
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const value: Cut = {
          input,
          principal: access.principal,
          sourceKey: inspection.sourceKey,
          stopGeneration: control.stopGeneration,
          expiresAt: now + CUT_LIFETIME_MS,
          plans,
        };
        const bytes = rescuePayloadBytes(value);
        if (bytes > MAX_CUT_BYTES) {
          unavailableReason = "no-candidate";
          plans = plans.map((plan) =>
            plan.candidate.disposition === "available"
              ? unavailable(plan.candidate.method, "seed-unavailable")
              : plan,
          );
        } else {
          for (const [digest, entry] of cuts) {
            if (entry.value.expiresAt <= now) removeCut(digest);
          }
          for (const digest of cuts.keys()) {
            if (cuts.size < MAX_CUTS && cutBytes + bytes <= MAX_RETAINED_CUT_BYTES) break;
            removeCut(digest);
          }
          cut = contextRescueToken();
          cuts.set(contextRescueDigest(cut), { value, bytes });
          cutBytes += bytes;
        }
      }
      return {
        version: 1,
        threadId,
        route,
        order,
        orderSource: view.thread.contextRescueOrder === undefined ? "default" : "thread",
        diagnosis: inspection.proof?.diagnosis ?? "unknown",
        candidates: plans.map(({ candidate }) => candidate),
        agentAllowanceSpent,
        ...(unavailableReason === undefined ? {} : { blocked: unavailableReason }),
        ...(cut === undefined ? {} : { cut }),
      } satisfies ContextRescuePreflight;
    },
    (effect, input) => asPublicError(input.threadId)(effect),
  );

  const start = Effect.fn("ContextRescueService.start")(
    function* (input: ContextRescueStartInput, access: ContextRescueAccess) {
      const { threadId, requestId } = input;
      yield* authorize(access, threadId, "operate");
      const cutDigest = contextRescueDigest(input.cut);
      const lookup = Effect.gen(function* () {
        const previous = yield* store.getByRequest(requestId);
        if (previous === undefined) return undefined;
        if (
          previous.record.receipt.threadId !== threadId ||
          previous.record.cutDigest !== cutDigest ||
          !samePrincipal(previous.record.principal, access.principal)
        ) {
          return yield* new ContextRescueError({ threadId, reason: "request-conflict" });
        }
        return previous.record.receipt;
      });
      const previous = yield* lookup;
      if (previous !== undefined) return previous;
      const cut = cuts.get(cutDigest)?.value;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      if (
        cut === undefined ||
        cut.input.threadId !== threadId ||
        !samePrincipal(cut.principal, access.principal) ||
        cut.expiresAt <= now
      ) {
        return yield* new ContextRescueError({ threadId, reason: "stale-cut" });
      }
      const view = yield* snapshot(threadId, yield* settings.getSettings);
      const current = yield* inspect(view, cut.input.route);
      if (current.source === undefined || current.sourceKey !== cut.sourceKey) {
        return yield* new ContextRescueError({ threadId, reason: current.blocked ?? "stale-cut" });
      }

      const source = current.source.providerThread;
      const nativeThreadId = source.nativeThreadRef?.nativeId;
      if (nativeThreadId == null) {
        return yield* new ContextRescueError({ threadId, reason: "source-unavailable" });
      }
      return yield* executor.withLock(
        threadId,
        Effect.gen(function* () {
          yield* authorize(access, threadId, "operate");
          const replay = yield* lookup;
          if (replay !== undefined) return replay;
          const control = yield* store.readThread(threadId);
          if (access.principal.kind === "agent" && control.spentSequence > control.promptSequence) {
            return yield* new ContextRescueError({ threadId, reason: "agent-limit-reached" });
          }
          const active = yield* store.getCurrent(threadId);
          if (
            active !== undefined &&
            (contextRescuePhaseBlocksQueue(active.record.receipt.phase) ||
              active.record.receipt.phase === "prepared") &&
            active.record.receipt.phase !== "delivery-unconfirmed" &&
            active.record.receipt.phase !== "seed-unavailable"
          ) {
            return yield* new ContextRescueError({ threadId, reason: "busy" });
          }
          if (
            control.stopGeneration !== cut.stopGeneration ||
            DateTime.toEpochMillis(yield* DateTime.now) >= cut.expiresAt
          ) {
            return yield* new ContextRescueError({ threadId, reason: "stale-cut" });
          }
          const latest = yield* snapshot(threadId, yield* settings.getSettings);
          if (latest.projectionKey !== view.projectionKey || latest.blocker !== undefined) {
            return yield* new ContextRescueError({ threadId, reason: "stale-cut" });
          }
          const captured = yield* (
            authority?.capture({ principal: access.principal, threadId }) ?? Effect.undefined
          );
          const receipt = {
            version: 1,
            id: contextRescueToken(),
            threadId,
            requestId,
            actor: access.principal.kind,
            route: cut.input.route,
            phase: "reserved",
            order: latest.thread.contextRescueOrder ?? ContextRescueMethod.literals,
            candidates: [],
            queueHeld: true,
            replacementCommitted: false,
            seedTransfer: "not-sent",
          } satisfies ContextRescueReceipt;
          const record: ContextRescueRecord = {
            receipt,
            principal: access.principal,
            stopGeneration: cut.stopGeneration,
            sourceKey: cut.sourceKey,
            source: {
              providerThreadId: source.id,
              providerSessionId: source.providerSessionId,
              nativeThreadId,
              historyHead: current.proof.historyHead,
              selection: view.thread.modelSelection,
            },
            cutDigest,
            plans: cut.plans,
            deadline: now + PREPARATION_LIFETIME_MS,
            markerOrdinal: yield* projections.getNextTurnItemOrdinal(threadId),
            ...(cut.input.generator === undefined ? {} : { generator: cut.input.generator }),
            ...(captured === undefined ? {} : { acceptedAuthority: captured }),
          };
          if (active !== undefined) checks.delete(active.record.receipt.id);
          if (authority === undefined) checks.set(receipt.id, access.authorize);
          const guardSettings = yield* settings.getSettings;
          const committed = yield* sink
            .commitContextRescue({
              record,
              guard: snapshot(threadId, guardSettings).pipe(
                Effect.map(
                  (v) => v.projectionKey === view.projectionKey && v.blocker === undefined,
                ),
              ),
            })
            .pipe(Effect.onError(() => Effect.sync(() => checks.delete(receipt.id))));
          if (!committed) {
            checks.delete(receipt.id);
            const replay = yield* lookup;
            if (replay !== undefined) return replay;
            return yield* new ContextRescueError({ threadId, reason: "stale-cut" });
          }
          removeCut(cutDigest);
          return receipt;
        }),
      );
    },
    (effect, input) => asPublicError(input.threadId)(effect),
  );

  const verifyAuthority = Effect.fn("ContextRescueService.verifyAuthority")(function* (
    record: ContextRescueRecord,
    stage: Parameters<ContextRescueAuthority["Service"]["verify"]>[0]["stage"],
  ) {
    const { receipt, principal, acceptedAuthority } = record;
    const check = checks.get(receipt.id);
    if (authority !== undefined) {
      return yield* authority.verify({
        principal,
        acceptedAuthority,
        threadId: receipt.threadId,
        stage,
      });
    }
    return check === undefined ? false : yield* check(receipt.threadId, "operate");
  });

  const move = Effect.fn("ContextRescueService.move")(function* (
    expected: ContextRescueVersionedRecord,
    change: Partial<ContextRescueReceipt>,
    input?: {
      readonly seed?: ContextRescueRecord["seed"];
      readonly target?: ContextRescueRecord["target"];
      readonly dropSeed?: boolean;
      readonly clearClaim?: boolean;
      readonly guard?: Effect.Effect<boolean, ContextRescueError>;
      readonly events?: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly buildEvents?: Effect.Effect<
        ReadonlyArray<OrchestrationV2DomainEvent> | undefined,
        ContextRescueError
      >;
    },
  ) {
    const { seed, ...rest } = expected.record;
    const {
      reason: priorReason,
      runId: priorRunId,
      messageId: priorMessageId,
      ...currentReceipt
    } = expected.record.receipt;
    const reason = change.reason ?? (change.phase === "delivered" ? undefined : priorReason);
    const keepClaim = change.phase !== "prepared" && input?.clearClaim !== true;
    const keptSeed = input?.dropSeed === true ? undefined : (input?.seed ?? seed);
    const next: ContextRescueRecord = {
      ...rest,
      receipt: {
        ...currentReceipt,
        ...(keepClaim && priorRunId !== undefined ? { runId: priorRunId } : {}),
        ...(keepClaim && priorMessageId !== undefined ? { messageId: priorMessageId } : {}),
        ...change,
        ...(reason === undefined ? {} : { reason }),
      },
      ...(input?.target === undefined ? {} : { target: input.target }),
      ...(keptSeed === undefined ? {} : { seed: keptSeed }),
    };
    const written = yield* sink.commitContextRescue({
      expected,
      record: next,
      ...(input?.guard === undefined ? {} : { guard: input.guard }),
      ...(input?.buildEvents === undefined ? {} : { buildEvents: input.buildEvents }),
      ...(input?.events === undefined ? {} : { events: input.events }),
    });
    return written ? { record: next, revision: expected.revision + 1 } : undefined;
  });

  const currentSource = Effect.fn("ContextRescueService.currentSource")(function* (
    row: ContextRescueVersionedRecord,
    stage: "private-read" | "issue" | "binding",
  ) {
    const { record } = row;
    const { receipt } = record;
    const { threadId, id, route } = receipt;
    const control = yield* store.readThread(threadId);
    if (
      control.receiptId !== id ||
      control.receiptRevision !== row.revision ||
      control.stopGeneration !== record.stopGeneration ||
      (control.phase !== "preparing" && control.phase !== "issuing")
    ) {
      return yield* new ContextRescueError({ threadId, reason: "interrupted" });
    }
    if (!(yield* verifyAuthority(record, stage))) {
      return yield* new ContextRescueError({ threadId, reason: "forbidden" });
    }
    if (DateTime.toEpochMillis(yield* DateTime.now) >= record.deadline) {
      return yield* new ContextRescueError({ threadId, reason: "expired" });
    }
    const view = yield* snapshot(threadId, yield* settings.getSettings);
    const inspection = yield* inspect(view, route);
    if (inspection.source === undefined || inspection.sourceKey !== record.sourceKey) {
      return yield* new ContextRescueError({ threadId, reason: "stale-cut" });
    }
    return { ...inspection, view };
  });

  const beginIssue = Effect.fn("ContextRescueService.beginIssue")(function* (
    expected: ContextRescueVersionedRecord,
    change: Partial<ContextRescueReceipt>,
  ) {
    const { receipt } = expected.record;
    const { threadId } = receipt;
    const cut = yield* currentSource(expected, "issue");
    if (receipt.route === "fresh" && methods !== undefined) {
      const planned = yield* methods.plan({
        source: cut.source,
        proof: cut.proof,
        order: receipt.order,
        generator: expected.record.generator,
      });
      const currentPlans = normalizeMethodPlans(receipt.order, planned);
      if (
        contextRescueJsonDigest(currentPlans) !== contextRescueJsonDigest(expected.record.plans)
      ) {
        return yield* new ContextRescueError({ threadId, reason: "stale-cut" });
      }
    }
    return yield* executor.withLock(
      threadId,
      Effect.gen(function* () {
        if (!(yield* verifyAuthority(expected.record, "issue"))) {
          return yield* new ContextRescueError({ threadId, reason: "forbidden" });
        }
        const guardSettings = yield* settings.getSettings.pipe(asPublicError(threadId));
        const advanced = yield* move(
          expected,
          { ...change, phase: "issuing" },
          {
            guard: snapshot(threadId, guardSettings).pipe(
              Effect.map(
                (view) =>
                  view.projectionKey === cut.view.projectionKey && view.blocker === undefined,
              ),
              asPublicError(threadId),
            ),
          },
        );
        if (advanced === undefined)
          return yield* new ContextRescueError({ threadId, reason: "stale-cut" });
        return { row: advanced, source: cut.source, proof: cut.proof };
      }),
    );
  });

  const failAttempt = Effect.fn("ContextRescueService.failAttempt")(function* (
    receipt: ContextRescueReceipt,
    reason: ContextRescueReason,
  ) {
    const current = yield* store.getCurrent(receipt.threadId);
    if (current?.record.receipt.id !== receipt.id) return;
    const status = current.record.receipt;
    if (status.phase !== "reserved" && status.phase !== "preparing" && status.phase !== "issuing")
      return;
    yield* move(current, {
      phase: "failed",
      reason,
      queueHeld: true,
      candidates: status.candidates.map((candidate) =>
        candidate.disposition === "preparing" || candidate.disposition === "issuing"
          ? { ...candidate, disposition: "failed", reason }
          : candidate,
      ),
    });
  });

  const prepare = Effect.fn("ContextRescueService.prepare")(function* (
    reserved: ContextRescueVersionedRecord,
  ) {
    const { receipt } = reserved.record;
    const { threadId, id } = receipt;
    let row: ContextRescueVersionedRecord | undefined = yield* move(reserved, {
      phase: "preparing",
    });
    if (row === undefined) return;
    const selected = yield* currentSource(row, "private-read");
    if (receipt.route === "native") {
      const native = selected.port.native;
      if (native === undefined) return yield* failAttempt(receipt, "unsupported");
      const issuing = yield* beginIssue(row, { preparationTransfer: "unconfirmed" });
      const result = yield* native
        .run({ source: issuing.source, proof: issuing.proof, reservationId: id })
        .pipe(Effect.orElseSucceed(() => ({ type: "unknown" as const })));
      if (result.type === "accepted") {
        yield* move(issuing.row, {
          phase: "completed",
          preparationTransfer: result.value.transfer,
        });
      } else {
        yield* move(issuing.row, {
          phase: "failed",
          reason: result.type === "refused" ? result.reason : "outcome-unknown",
          preparationTransfer: result.type === "refused" ? result.transfer : "unconfirmed",
        });
      }
      return;
    }

    const fresh = selected.port.fresh;
    if (fresh === undefined || methods === undefined)
      return yield* failAttempt(receipt, "unsupported");
    for (const plan of row.record.plans) {
      const candidate = plan.candidate;
      const method = candidate.method;
      const reached: ReadonlyArray<ContextRescueCandidate> = row.record.receipt.candidates;
      if (candidate.disposition !== "available") {
        row = yield* move(row, { candidates: [...reached, candidate] });
        if (row === undefined) return;
        continue;
      }
      row = yield* move(row, {
        method,
        phase: "preparing",
        candidates: [...reached, { ...candidate, disposition: "preparing", transfer: "not-sent" }],
      });
      if (row === undefined) return;
      const source: Effect.Success<ReturnType<typeof currentSource>> = yield* currentSource(
        row,
        "private-read",
      );
      const selection = candidate.targetSelection ?? source.source.thread.modelSelection;
      if (
        selection.instanceId !== source.source.thread.providerInstanceId ||
        (method !== "promotion" && !sameSelection(selection, source.source.thread.modelSelection))
      ) {
        return yield* failAttempt(receipt, "stale-cut");
      }
      const evidence: {
        row: ContextRescueVersionedRecord;
        issued: boolean;
        stopped: boolean;
        transfer: NonNullable<ContextRescueCandidate["transfer"]>;
      } = { row, issued: false, stopped: false, transfer: "not-sent" };
      const issue = Effect.fn("ContextRescueService.issueSeed")(function* <E>(
        action: Effect.Effect<SeedResult, E>,
      ) {
        if (method !== "soft" || evidence.issued)
          return yield* new ContextRescueError({ threadId, reason: "pre-issue-refused" });
        evidence.issued = true;
        const issuing = yield* beginIssue(evidence.row, {
          candidates: [
            ...reached,
            { ...candidate, disposition: "issuing", transfer: "unconfirmed" },
          ],
        }).pipe(asPublicError(threadId));
        evidence.row = issuing.row;
        const result = yield* action.pipe(
          Effect.orElseSucceed(() => ({ type: "unknown" as const })),
        );
        evidence.transfer =
          result.type === "accepted"
            ? "confirmed"
            : result.type === "refused"
              ? result.transfer
              : "unconfirmed";
        const current = yield* store.get(id);
        if (current?.record.receipt.method === method) {
          if (current.record.receipt.phase === "stopped") {
            evidence.stopped = true;
            yield* move(current, {
              candidates: [
                ...reached,
                {
                  ...candidate,
                  disposition: "failed",
                  reason: result.type === "refused" ? result.reason : "interrupted",
                  transfer: evidence.transfer,
                },
              ],
            });
          } else if (current.record.receipt.phase === "issuing") {
            const withEvidence = yield* move(current, {
              candidates: [
                ...reached,
                { ...candidate, disposition: "issuing", transfer: evidence.transfer },
              ],
            });
            if (withEvidence !== undefined) evidence.row = withEvidence;
          }
        }
        return result;
      }, asPublicError(threadId));
      const built: SeedResult = yield* methods.prepare({
        plan,
        receiptId: id,
        source: source.source,
        issue,
      });
      const { row: point, issued, stopped, transfer } = evidence;
      if (stopped) return;
      const latestControl = yield* store.readThread(threadId);
      if (
        latestControl.receiptId !== id ||
        latestControl.stopGeneration !== point.record.stopGeneration ||
        latestControl.phase === "stopped"
      ) {
        return;
      }
      if (
        built.type === "accepted" &&
        (transfer === "unconfirmed" || (method === "soft" && !issued))
      ) {
        return yield* failAttempt(receipt, "outcome-unknown");
      }
      if (built.type !== "accepted") {
        const reason: ContextRescueReason =
          built.type === "unknown" ? "outcome-unknown" : built.reason;
        const canAdvance: boolean =
          built.type === "refused" && built.transfer === "not-sent" && transfer === "not-sent";
        row = yield* move(point, {
          phase: canAdvance ? "preparing" : "failed",
          ...(canAdvance ? {} : { reason }),
          candidates: [
            ...reached,
            {
              ...candidate,
              disposition: "failed",
              reason,
              transfer: issued
                ? transfer
                : built.type === "refused"
                  ? built.transfer
                  : "unconfirmed",
            },
          ],
        });
        if (row === undefined || !canAdvance) return;
        continue;
      }
      const seed = built.value;
      if (
        seed.method !== method ||
        !seedFitsBudget(seed) ||
        seed.digest !== contextRescueJsonDigest(seed.payload)
      ) {
        return yield* failAttempt(receipt, "seed-unavailable");
      }
      const preparedIssue = yield* beginIssue(point, {
        preparationTransfer: "unconfirmed",
        candidates: [...reached, { ...candidate, disposition: "issuing", transfer }],
      });
      const { row: issuing, source: issuingSource, proof: issuingProof } = preparedIssue;
      const binding = yield* fresh
        .prepare({
          source: issuingSource,
          proof: issuingProof,
          selection,
          reservationId: id,
        })
        .pipe(Effect.orElseSucceed(() => ({ type: "unknown" as const })));
      if (binding.type !== "accepted") {
        const reason = binding.type === "refused" ? binding.reason : "outcome-unknown";
        const canAdvance =
          binding.type === "refused" && binding.transfer === "not-sent" && transfer === "not-sent";
        row = yield* move(issuing, {
          phase: canAdvance ? "preparing" : "failed",
          preparationTransfer: binding.type === "refused" ? binding.transfer : "unconfirmed",
          ...(canAdvance ? {} : { reason }),
          candidates: [
            ...reached,
            {
              ...candidate,
              disposition: "failed",
              reason,
              transfer:
                transfer === "confirmed"
                  ? transfer
                  : binding.type === "refused"
                    ? binding.transfer
                    : "unconfirmed",
            },
          ],
        });
        if (row === undefined || !canAdvance) return;
        continue;
      }
      const verified = yield* currentSource(issuing, "binding");
      const old = verified.source.providerThread;
      const preparedBinding = binding.value;
      if (preparedBinding.kind === "confirmed") {
        if (
          preparedBinding.nativeThreadId.trim() === "" ||
          preparedBinding.nativeThreadId === old.nativeThreadRef?.nativeId
        ) {
          return yield* failAttempt(receipt, "binding-conflict");
        }
      } else if (preparedBinding.reservationKey.trim() === "") {
        return yield* failAttempt(receipt, "binding-conflict");
      }
      const targetBinding =
        preparedBinding.kind === "confirmed"
          ? ({ kind: "confirmed", nativeThreadId: preparedBinding.nativeThreadId } as const)
          : ({ kind: "pending", reservationKey: preparedBinding.reservationKey } as const);
      const replacementId = ProviderThreadId.make(contextRescueToken());
      const now = yield* DateTime.now;
      const replacement = {
        id: replacementId,
        driver: old.driver,
        providerInstanceId: old.providerInstanceId,
        providerSessionId: preparedBinding.providerSessionId ?? null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef:
          preparedBinding.kind === "confirmed"
            ? {
                driver: old.driver,
                nativeId: preparedBinding.nativeThreadId,
                strength: "strong" as const,
              }
            : null,
        nativeConversationHeadRef: null,
        status: "not_loaded" as const,
        firstRunOrdinal:
          (verified.view.runs.findLast((r) => r.status !== "queued")?.ordinal ?? 0) + 1,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      yield* executor.withLock(
        threadId,
        Effect.gen(function* () {
          if (!(yield* verifyAuthority(issuing.record, "binding"))) {
            return yield* failAttempt(receipt, "forbidden");
          }
          const guardSettings = yield* settings.getSettings.pipe(asPublicError(threadId));
          const swapped = yield* move(
            issuing,
            {
              phase: "prepared",
              replacementCommitted: true,
              method,
              queueHeld: true,
              candidates: [...reached, { ...candidate, disposition: "prepared", transfer }],
            },
            {
              seed,
              target: {
                providerThreadId: replacementId,
                binding: targetBinding,
                ...(targetBinding.kind === "confirmed"
                  ? { confirmedNativeThreadId: targetBinding.nativeThreadId }
                  : {}),
                selection,
              },
              guard: Effect.gen(function* () {
                const current = yield* snapshot(threadId, guardSettings);
                if (
                  current.projectionKey !== verified.view.projectionKey ||
                  current.blocker !== undefined
                ) {
                  return false;
                }
                if (targetBinding.kind === "confirmed") {
                  return !(yield* store.hasNativeBinding({
                    driver: old.driver,
                    instanceId: old.providerInstanceId,
                    nativeThreadId: targetBinding.nativeThreadId,
                  }));
                }
                return true;
              }).pipe(asPublicError(threadId)),
              events: [
                {
                  id: EventId.make(contextRescueToken()),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: now,
                  payload: { ...old, status: "closed", contextRescueRetired: true, updatedAt: now },
                },
                {
                  id: EventId.make(contextRescueToken()),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: now,
                  payload: replacement,
                },
                {
                  id: EventId.make(contextRescueToken()),
                  type: "thread.metadata-updated",
                  threadId,
                  occurredAt: now,
                  payload: {
                    ...verified.source.thread,
                    activeProviderThreadId: replacementId,
                    modelSelection: selection,
                    contextRescueBoundaryOrdinal: replacement.firstRunOrdinal,
                    updatedAt: now,
                  },
                },
              ],
            },
          );
          if (swapped === undefined) yield* failAttempt(receipt, "binding-conflict");
        }),
      );
      return;
    }
    yield* failAttempt(receipt, "no-candidate");
  });

  const runOne = Effect.fn("ContextRescueService.runOne")(function* () {
    const reserved = yield* store.nextReserved();
    if (reserved === undefined) return false;
    const { receipt } = reserved.record;
    const cancellationId = contextRescueCancellationId(receipt.id);
    const cancellation = outbox.awaitCancellation(cancellationId);
    yield* Effect.raceFirst(prepare(reserved), cancellation).pipe(
      Effect.timeoutOption(PREPARATION_LIFETIME_MS),
      Effect.flatMap(
        Option.match({
          onNone: () => failAttempt(receipt, "expired"),
          onSome: () => Effect.void,
        }),
      ),
      Effect.catch((error) =>
        failAttempt(receipt, isContextRescueError(error) ? error.reason : "outcome-unknown"),
      ),
      Effect.ensuring(outbox.clearCancellation(cancellationId)),
    );
    return true;
  });

  const status = Effect.fn("ContextRescueService.status")(
    function* (input: ContextRescueStatusInput, access: ContextRescueAccess) {
      yield* authorize(access, input.threadId, "read");
      const row =
        input.receiptId === undefined
          ? yield* store.getCurrent(input.threadId)
          : yield* store.get(input.receiptId);
      return row?.record.receipt.threadId === input.threadId ? row.record.receipt : null;
    },
    (effect, input) => asPublicError(input.threadId)(effect),
  );

  const details = Effect.fn("ContextRescueService.details")(
    function* (input: ContextRescueDetailsInput, access: ContextRescueAccess) {
      if (access.principal.kind !== "human")
        return yield* new ContextRescueError({ threadId: input.threadId, reason: "forbidden" });
      yield* authorize(access, input.threadId, "content");
      if (input.cut !== undefined) {
        const cut = cuts.get(contextRescueDigest(input.cut))?.value;
        if (
          cut === undefined ||
          cut.input.threadId !== input.threadId ||
          !samePrincipal(cut.principal, access.principal) ||
          cut.expiresAt <= DateTime.toEpochMillis(yield* DateTime.now)
        )
          return null;
        const plan =
          input.method !== undefined
            ? cut.plans.find(({ candidate }) => candidate.method === input.method)
            : (cut.plans.find(
                ({ candidate, inputText }) =>
                  candidate.disposition === "available" && inputText !== undefined,
              ) ?? cut.plans.find(({ inputText }) => inputText !== undefined));
        const inputText = plan?.inputText;
        return inputText === undefined ? {} : { inputText };
      }
      const current =
        input.receiptId === undefined
          ? yield* store.getCurrent(input.threadId)
          : yield* store.get(input.receiptId);
      const record = current?.record;
      if (record === undefined || record.receipt.threadId !== input.threadId) return null;
      const targetMethod = input.method ?? record.receipt.method;
      const inputText =
        targetMethod !== undefined
          ? record.plans.find(({ candidate }) => candidate.method === targetMethod)?.inputText
          : (record.plans.find(
              ({ candidate, inputText }) =>
                candidate.disposition === "available" && inputText !== undefined,
            )?.inputText ??
            record.plans.find(({ inputText }) => inputText !== undefined)?.inputText);
      const seedText =
        targetMethod === record.receipt.method &&
        record.seed?.format === "text" &&
        typeof record.seed.payload === "string"
          ? record.seed.payload
          : undefined;
      return {
        receiptId: record.receipt.id,
        ...(inputText === undefined ? {} : { inputText }),
        ...(seedText === undefined ? {} : { seedText }),
      } satisfies ContextRescueDetails;
    },
    (effect, input) => asPublicError(input.threadId)(effect),
  );

  const discard = Effect.fn("ContextRescueService.discard")(
    function* (input: ContextRescueDiscardInput, access: ContextRescueAccess) {
      yield* authorize(access, input.threadId, "operate");
      return yield* executor.withLock(
        input.threadId,
        Effect.gen(function* () {
          yield* authorize(access, input.threadId, "operate");
          const row = yield* store.getCurrent(input.threadId);
          if (row?.record.receipt.id !== input.receiptId) {
            return yield* new ContextRescueError({ threadId: input.threadId, reason: "stale-cut" });
          }
          const { receipt } = row.record;
          if (receipt.phase === "discarded") return receipt;
          if (
            receipt.phase !== "prepared" &&
            receipt.phase !== "seed-unavailable" &&
            receipt.phase !== "delivery-unconfirmed"
          ) {
            return yield* new ContextRescueError({ threadId: input.threadId, reason: "busy" });
          }
          const result = yield* move(
            row,
            { phase: "discarded", queueHeld: true },
            {
              dropSeed: receipt.phase !== "delivery-unconfirmed",
            },
          );
          if (result === undefined)
            return yield* new ContextRescueError({ threadId: input.threadId, reason: "stale-cut" });
          return result.record.receipt;
        }),
      );
    },
    (effect, input) => asPublicError(input.threadId)(effect),
  );

  const getDelivery = Effect.fn("ContextRescueService.getDelivery")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const row = yield* store.getCurrent(threadId);
    return row?.record.receipt.runId === runId ? row : undefined;
  });

  const releaseUnissued = Effect.fn("ContextRescueService.releaseUnissued")(function* (
    threadId: ThreadId,
    runId: RunId,
    reason: ContextRescueReason,
  ) {
    const current = yield* getDelivery(threadId, runId);
    if (current?.record.receipt.phase !== "claimed") return;
    yield* move(current, { phase: "prepared", reason, queueHeld: true, seedTransfer: "not-sent" });
  });

  const acknowledgeDelivery = Effect.fn("ContextRescueService.acknowledgeDelivery")(
    function* (input: {
      readonly receiptId: string;
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly messageId: Adapter.ProviderAdapterV2TurnInput["message"]["messageId"];
      readonly providerThreadId: ProviderThreadId;
      readonly nativeThreadId: string;
      readonly reservationKey?: string;
    }) {
      return yield* executor.withLock(
        input.threadId,
        Effect.gen(function* () {
          const row = yield* store.get(input.receiptId);
          const target = row?.record.target;
          const receipt = row?.record.receipt;
          if (
            row === undefined ||
            target === undefined ||
            receipt === undefined ||
            receipt.threadId !== input.threadId ||
            receipt.runId !== input.runId ||
            receipt.messageId !== input.messageId ||
            target.providerThreadId !== input.providerThreadId ||
            input.nativeThreadId.trim() === ""
          )
            return false;
          const { binding, pendingDelivery } = target;
          if (binding.kind === "pending" && input.reservationKey !== binding.reservationKey)
            return false;
          if (receipt.phase === "delivered") {
            return (
              (target.confirmedNativeThreadId ??
                (binding.kind === "confirmed" ? binding.nativeThreadId : undefined)) ===
              input.nativeThreadId
            );
          }
          if (receipt.phase !== "delivering" && receipt.phase !== "delivery-unconfirmed")
            return false;
          if (binding.kind === "confirmed" && input.nativeThreadId !== binding.nativeThreadId)
            return false;
          const buildEvents =
            binding.kind !== "pending"
              ? undefined
              : Effect.gen(function* () {
                  if (
                    pendingDelivery === undefined ||
                    input.nativeThreadId === row.record.source.nativeThreadId ||
                    (pendingDelivery.nativeThreadId !== undefined &&
                      pendingDelivery.nativeThreadId !== input.nativeThreadId)
                  )
                    return undefined;
                  const control = yield* store.readThread(input.threadId);
                  if (control.receiptId !== receipt.id || control.receiptRevision !== row.revision)
                    return undefined;
                  const view = yield* projections.getThreadRecords(
                    input.threadId,
                    ["providerThreads", "attempts"],
                    {
                      providerThreadIds: [target.providerThreadId],
                      runIds: [input.runId],
                    },
                  );
                  const replacement = view.providerThreads[0];
                  const attempt = view.attempts.find(({ id }) => id === pendingDelivery.attemptId);
                  if (
                    view.thread.activeProviderThreadId !== target.providerThreadId ||
                    replacement === undefined ||
                    replacement.contextRescueRetired === true ||
                    replacement.nativeThreadRef !== null ||
                    attempt?.providerThreadId !== target.providerThreadId ||
                    attempt.nativeThreadId !== undefined ||
                    (yield* store.hasNativeBinding({
                      driver: replacement.driver,
                      instanceId: replacement.providerInstanceId,
                      nativeThreadId: input.nativeThreadId,
                    }))
                  )
                    return undefined;
                  const now = yield* DateTime.now;
                  return [
                    {
                      id: EventId.make(contextRescueToken()),
                      type: "provider-thread.updated",
                      threadId: input.threadId,
                      occurredAt: now,
                      payload: {
                        ...replacement,
                        nativeThreadRef: {
                          driver: replacement.driver,
                          nativeId: input.nativeThreadId,
                          strength: "strong",
                        },
                        updatedAt: now,
                      },
                    },
                    {
                      id: EventId.make(contextRescueToken()),
                      type: "run-attempt.updated",
                      threadId: input.threadId,
                      runId: input.runId,
                      occurredAt: now,
                      payload: { ...attempt, nativeThreadId: input.nativeThreadId },
                    },
                  ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
                }).pipe(asPublicError(input.threadId));
          const { pendingDelivery: _settled, ...keptTarget } = target;
          return (
            (yield* move(
              row,
              { phase: "delivered", seedTransfer: "confirmed" },
              {
                target: { ...keptTarget, confirmedNativeThreadId: input.nativeThreadId },
                ...(buildEvents === undefined ? {} : { buildEvents }),
              },
            )) !== undefined
          );
        }),
      );
    },
  );

  const deliver = Effect.fn("ContextRescueService.deliver")(
    function* (
      turn: Adapter.ProviderAdapterV2TurnInput,
      runtime: Pick<
        Adapter.ProviderAdapterV2SessionRuntime,
        "instanceId" | "deliverRescueSeed" | "settleRejectedRescueDelivery"
      >,
    ) {
      const { threadId, runId } = turn;
      const row = yield* getDelivery(threadId, runId);
      const seed = row?.record.seed;
      const target = row?.record.target;
      if (row?.record.receipt.phase !== "claimed" || seed === undefined || target === undefined) {
        return yield* new ContextRescueError({ threadId, reason: "interrupted" });
      }
      const makeGuard = Effect.fn("ContextRescueService.guardDelivery")(function* (
        config: Effect.Success<typeof settings.getSettings>,
      ) {
        const { thread, runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
          runIds: [runId],
        });
        const generation = (yield* store.readThread(threadId)).stopGeneration;
        const run = runs[0];
        if (generation !== row.record.stopGeneration) return "interrupted" as const;
        if (
          thread.activeProviderThreadId !== target.providerThreadId ||
          thread.deletedAt !== null ||
          thread.archivedAt !== null ||
          !resolveProjectProviderInstanceEnabled(
            config,
            thread.projectId,
            turn.modelSelection.instanceId,
          ) ||
          run?.status !== "running" ||
          run.activeAttemptId !== turn.attemptId ||
          turn.message.messageId !== row.record.receipt.messageId
        ) {
          return "stale-cut" as const;
        }
        const nativeId = turn.providerThread.nativeThreadRef?.nativeId;
        const nativeMatches =
          target.binding.kind === "confirmed"
            ? nativeId === target.binding.nativeThreadId
            : nativeId == null ||
              (nativeId.trim() !== "" &&
                nativeId !== row.record.source.nativeThreadId &&
                !(yield* store.hasNativeBinding({
                  driver: turn.providerThread.driver,
                  instanceId: target.selection.instanceId,
                  nativeThreadId: nativeId,
                  excludeProviderThreadId: target.providerThreadId,
                })));
        if (
          !sameSelection(thread.modelSelection, target.selection) ||
          !sameSelection(turn.modelSelection, target.selection) ||
          turn.providerThread.id !== target.providerThreadId ||
          !nativeMatches ||
          runtime.instanceId !== target.selection.instanceId
        ) {
          return "prompt-incompatible" as const;
        }
        return "ok" as const;
      });
      const adapter = yield* adapters.get(target.selection.instanceId).pipe(Effect.option);
      const fresh = Option.getOrUndefined(adapter)?.contextRescue?.fresh;
      const send = runtime.deliverRescueSeed;
      if (seed.digest !== contextRescueJsonDigest(seed.payload)) {
        yield* move(
          row,
          {
            phase: "seed-unavailable",
            reason: "seed-unavailable",
            queueHeld: true,
            seedTransfer: "not-sent",
          },
          { dropSeed: true, clearClaim: true },
        );
        return yield* new ContextRescueError({ threadId, reason: "seed-unavailable" });
      }
      if (!(yield* verifyAuthority(row.record, "delivery"))) {
        yield* releaseUnissued(threadId, runId, "forbidden");
        return yield* new ContextRescueError({ threadId, reason: "forbidden" });
      }
      const guardResult = yield* makeGuard(yield* settings.getSettings);
      if (guardResult !== "ok") {
        yield* releaseUnissued(threadId, runId, guardResult);
        return yield* new ContextRescueError({ threadId, reason: guardResult });
      }
      if (
        fresh === undefined ||
        send === undefined ||
        !(yield* fresh.checkReplayBudget({ seed, turn }))
      ) {
        yield* releaseUnissued(threadId, runId, "prompt-incompatible");
        return yield* new ContextRescueError({ threadId, reason: "prompt-incompatible" });
      }
      const receiptId = row.record.receipt.id;
      const cancellationId = contextRescueCancellationId(receiptId);
      const cancellation = outbox.awaitCancellation(cancellationId);
      return yield* executor
        .withLock(
          threadId,
          Effect.gen(function* () {
            if (!(yield* verifyAuthority(row.record, "delivery"))) {
              return { status: "forbidden" as const };
            }
            const guardSettings = yield* settings.getSettings.pipe(asPublicError(threadId));
            const earlyNativeId = turn.providerThread.nativeThreadRef?.nativeId;
            const locked = yield* move(
              row,
              { phase: "delivering", seedTransfer: "unconfirmed" },
              {
                ...(target.binding.kind !== "pending"
                  ? {}
                  : {
                      target: {
                        ...target,
                        pendingDelivery: {
                          attemptId: turn.attemptId,
                          ...(earlyNativeId == null ? {} : { nativeThreadId: earlyNativeId }),
                        },
                      },
                    }),
                guard: makeGuard(guardSettings).pipe(
                  Effect.flatMap((reason) =>
                    reason === "ok"
                      ? Effect.succeed(true)
                      : Effect.fail(new ContextRescueError({ threadId, reason })),
                  ),
                  asPublicError(threadId),
                ),
              },
            );
            return locked === undefined
              ? { status: "stale-cut" as const }
              : { status: "ok" as const, row: locked };
          }).pipe(
            Effect.catchTags({
              ContextRescueError: ({ reason }) => Effect.succeed({ status: reason }),
            }),
          ),
        )
        .pipe(
          Effect.flatMap((entered) =>
            Effect.gen(function* () {
              if (entered.status !== "ok") {
                const reason = entered.status;
                yield* releaseUnissued(threadId, runId, reason);
                return yield* new ContextRescueError({ threadId, reason });
              }
              const issuing = entered.row;
              const result = yield* Effect.raceFirst(
                send({ receiptId, seed, turn, binding: target.binding }).pipe(
                  Effect.orElseSucceed(() => ({ type: "unknown" as const })),
                ),
                cancellation.pipe(Effect.as({ type: "unknown" as const })),
              );
              if (result.type === "accepted") {
                const confirmed = yield* acknowledgeDelivery({
                  receiptId,
                  threadId,
                  runId,
                  messageId: turn.message.messageId,
                  providerThreadId: target.providerThreadId,
                  nativeThreadId: result.value.nativeThreadId,
                  ...(result.value.reservationKey === undefined
                    ? {}
                    : { reservationKey: result.value.reservationKey }),
                }).pipe(
                  Effect.onError(() => runtime.settleRejectedRescueDelivery?.(turn) ?? Effect.void),
                );
                if (confirmed) return;
                yield* runtime.settleRejectedRescueDelivery?.(turn) ?? Effect.void;
                yield* move(issuing, {
                  phase: "delivery-unconfirmed",
                  queueHeld: true,
                  reason: "binding-conflict",
                  seedTransfer: "unconfirmed",
                });
                return yield* new ContextRescueError({ threadId, reason: "binding-conflict" });
              }
              const notSent = result.type === "refused" && result.transfer === "not-sent";
              const reason = result.type === "refused" ? result.reason : "outcome-unknown";
              yield* move(
                issuing,
                {
                  phase: notSent ? "prepared" : "delivery-unconfirmed",
                  queueHeld: true,
                  reason,
                  seedTransfer: result.type === "refused" ? result.transfer : "unconfirmed",
                },
                notSent ? { target } : undefined,
              );
              return yield* new ContextRescueError({ threadId, reason });
            }),
          ),
          Effect.ensuring(outbox.clearCancellation(cancellationId)),
        );
    },
    (effect, turn) => asPublicError(turn.threadId)(Effect.asVoid(effect)),
  );

  const recover = Effect.fn("ContextRescueService.recover")(function* () {
    cuts.clear();
    cutBytes = 0;
    const recoveredRunIds = new Set<RunId>();
    for (const row of yield* store.listUnsettled()) {
      if (row === undefined) continue;
      const { receipt, seed } = row.record;
      if (
        (receipt.phase === "claimed" || receipt.phase === "delivering") &&
        receipt.runId !== undefined
      ) {
        recoveredRunIds.add(receipt.runId);
      }
      if (receipt.phase !== "prepared") {
        yield* outbox.signalCancellations([contextRescueCancellationId(receipt.id)]);
      }
      const seedValid = seed !== undefined && seed.digest === contextRescueJsonDigest(seed.payload);
      if (receipt.phase === "prepared" && seedValid) continue;
      if (receipt.phase === "delivering") {
        yield* move(row, {
          phase: "delivery-unconfirmed",
          reason: "outcome-unknown",
          seedTransfer: "unconfirmed",
          queueHeld: true,
        });
      } else if (receipt.phase === "claimed" && seedValid) {
        yield* move(row, { phase: "prepared", queueHeld: true });
      } else if (receipt.replacementCommitted) {
        yield* move(
          row,
          {
            phase: "seed-unavailable",
            reason: "seed-unavailable",
            queueHeld: true,
          },
          { dropSeed: true, clearClaim: true },
        );
      } else {
        yield* failAttempt(
          receipt,
          receipt.phase === "issuing" ? "outcome-unknown" : "interrupted",
        );
      }
    }
    return recoveredRunIds as ReadonlySet<RunId>;
  });

  return {
    preflight,
    start,
    status,
    details,
    discard,
    hasPendingWork: () => store.hasPendingReserved(),
    runOne,
    recover,
    getDelivery,
    releaseUnissued,
    acknowledgeDelivery,
    deliver,
  };
});

export class ContextRescueService extends Context.Service<
  ContextRescueService,
  Effect.Success<typeof make>
>()("t3/orchestration-v2/ContextRescueService") {}

export const layer = Layer.effect(ContextRescueService, make);
