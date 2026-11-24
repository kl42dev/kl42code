import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  EnvironmentAuthorizationError,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadToolsReadCapabilities,
  ThreadToolsReadError,
  ToolkitPolicySummary,
  type AuthEnvironmentScope,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
  type ThreadToolsSnapshot,
} from "@t3tools/contracts";
import type { TeamHostProfile } from "@t3tools/contracts/teamHostAccess";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { AsyncResult, Atom } from "effect/reactivity";

import type { PreparedConnection, TeamHostHttpAuthorization } from "../connection/model.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type {
  TeamHostConnection,
  TeamHostConnectionState,
} from "../connection/teamHostConnections.ts";
import {
  EnvironmentRpcRequestObserver,
  currentSession,
  isAuthorizationFailure,
  isRpcClientError,
  requestInSession,
  requestThreadToolsRead,
  subscribe,
} from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { applyOrchestrationV2ProjectionEvent } from "../state/orchestrationV2Projection.ts";
import { applyShellStreamEvent, mergeShellSnapshotProjects } from "../state/shellReducer.ts";
import type { ThreadToolsReadState } from "../state/threadToolsFixtures.ts";

export type TeamHostThreadToolsReadOutcome =
  | { readonly status: "unsupported" }
  | { readonly status: "forbidden" }
  | { readonly status: "ready"; readonly snapshot: ThreadToolsSnapshot }
  | { readonly status: "error"; readonly reason: ThreadToolsReadError["reason"] };

export interface TeamHostThreadToolsReadInput {
  readonly threadId: ThreadId;
  readonly capabilities: ThreadToolsReadCapabilities;
  readonly session: RpcSession;
  readonly prepared: PreparedConnection;
  readonly authorization: TeamHostHttpAuthorization;
}

export type TeamHostThreadToolsReader = (
  input: TeamHostThreadToolsReadInput,
) => Effect.Effect<TeamHostThreadToolsReadOutcome, never, EnvironmentSupervisor>;

export interface TeamHostLeaseIdentity {
  readonly generation: number;
  readonly profile: TeamHostProfile;
  readonly permissions: ReadonlyArray<AuthEnvironmentScope>;
  readonly expiresAtEpochMs: number;
}

export function extractTeamHostLease(state: TeamHostConnectionState): TeamHostLeaseIdentity | null {
  if (state.closed || state.connection.phase !== "connected" || state.access === null) {
    return null;
  }
  return {
    generation: state.connection.generation,
    profile: state.access.profile,
    permissions: state.access.permissions,
    expiresAtEpochMs: state.access.expiresAtEpochMs,
  };
}

export function sameTeamHostLease(
  left: TeamHostLeaseIdentity | null,
  right: TeamHostLeaseIdentity | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return (
    left.generation === right.generation &&
    left.profile === right.profile &&
    left.expiresAtEpochMs === right.expiresAtEpochMs &&
    left.permissions.length === right.permissions.length &&
    left.permissions.every((scope, index) => scope === right.permissions[index])
  );
}

const decodeReadCapabilities = Schema.decodeUnknownOption(ThreadToolsReadCapabilities);
const decodePolicySummary = Schema.decodeUnknownOption(ToolkitPolicySummary);
const isThreadToolsReadError = Schema.is(ThreadToolsReadError);
const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);

const defaultTeamHostReadThreadTools: TeamHostThreadToolsReader = ({ threadId }) =>
  requestThreadToolsRead({ threadId }).pipe(
    Effect.map((snapshot): TeamHostThreadToolsReadOutcome => ({ status: "ready", snapshot })),
    Effect.catchCause((cause): Effect.Effect<TeamHostThreadToolsReadOutcome> => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
      const error = Option.getOrNull(Cause.findErrorOption(cause));
      if (isAuthorizationFailure(cause) || isEnvironmentAuthorizationError(error)) {
        return Effect.succeed({ status: "forbidden" });
      }
      if (isThreadToolsReadError(error)) {
        return Effect.succeed({ status: "error", reason: error.reason });
      }
      if (
        Cause.isTimeoutError(error) ||
        (isRpcClientError(error) &&
          error.reason._tag === "RpcClientDefect" &&
          /timeout/i.test(error.reason.message))
      ) {
        return Effect.succeed({ status: "error", reason: "timeout" });
      }
      return Effect.succeed({ status: "error", reason: "unavailable" });
    }),
  );

export interface ToolkitPolicySummaryStreamInput {
  readonly source: unknown;
  readonly sequence?: number | undefined;
}

export interface ToolkitPolicySummaryObservation {
  readonly summary: ToolkitPolicySummary | undefined;
  readonly present: boolean;
  readonly source: "detail" | "shell" | "none";
  readonly hasObservedSummary: boolean;
  readonly removalCount: number;
  readonly versionKey: string;
}

export const EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION: ToolkitPolicySummaryObservation = {
  summary: undefined,
  present: false,
  source: "none",
  hasObservedSummary: false,
  removalCount: 0,
  versionKey: "absent:0",
};

interface StreamSummaryMemory {
  readonly present: boolean;
  readonly summaryKey: string | null;
}

interface PendingUnsequencedRemoval {
  readonly by: "detail" | "shell";
  readonly supersededSummaryKey: string | null;
  readonly supersededRevision: number | null;
}

interface ToolkitPolicySummaryTrackerState {
  readonly observation: ToolkitPolicySummaryObservation;
  readonly detail: StreamSummaryMemory | null;
  readonly shell: StreamSummaryMemory | null;
  readonly removedAtSequence: number | null;
  readonly pendingUnsequencedRemoval: PendingUnsequencedRemoval | null;
}

export const INITIAL_TOOLKIT_POLICY_SUMMARY_TRACKER: ToolkitPolicySummaryTrackerState = {
  observation: EMPTY_TOOLKIT_POLICY_SUMMARY_OBSERVATION,
  detail: null,
  shell: null,
  removedAtSequence: null,
  pendingUnsequencedRemoval: null,
};

function readOptionalPolicySummary(thread: unknown): ToolkitPolicySummary | undefined {
  if (thread === null || typeof thread !== "object" || !("toolkitPolicySummary" in thread)) {
    return undefined;
  }
  const raw = (thread as { readonly toolkitPolicySummary?: unknown }).toolkitPolicySummary;
  if (raw === undefined) return undefined;
  return Option.getOrUndefined(decodePolicySummary(raw));
}

function formatPolicySummaryKey(summary: ToolkitPolicySummary): string {
  return `${summary.version}:${summary.revision}:${summary.restrictedWork}:${summary.unknownOffCount}:${summary.off.join(",")}`;
}

/** Advances the unified detail+shell policy-summary observer without firing on unrelated updates. */
export function advanceToolkitPolicySummaryTracker(
  previous: ToolkitPolicySummaryTrackerState,
  input: {
    readonly detail: ToolkitPolicySummaryStreamInput | null;
    readonly shell: ToolkitPolicySummaryStreamInput | null;
  },
): ToolkitPolicySummaryTrackerState {
  const { detail, shell } = input;
  const detailSummary = detail === null ? undefined : readOptionalPolicySummary(detail.source);
  const shellSummary = shell === null ? undefined : readOptionalPolicySummary(shell.source);
  const detailKey = detailSummary === undefined ? null : formatPolicySummaryKey(detailSummary);
  const shellKey = shellSummary === undefined ? null : formatPolicySummaryKey(shellSummary);
  const detailSeq =
    detail?.sequence !== undefined && detail.sequence > 0 ? detail.sequence : undefined;
  const shellSeq = shell?.sequence !== undefined && shell.sequence > 0 ? shell.sequence : undefined;

  let selectedSummary: ToolkitPolicySummary | undefined;
  let selectedSource: "detail" | "shell" | "none";
  let selectedSeq: number | undefined;
  let pendingUnsequencedRemoval = previous.pendingUnsequencedRemoval;

  if (detail === null && shell === null) {
    selectedSummary = undefined;
    selectedSource = "none";
    selectedSeq = undefined;
    pendingUnsequencedRemoval = null;
  } else if (detail === null || shell === null) {
    const onlyShell = detail === null;
    const candidate = onlyShell ? shellSummary : detailSummary;
    const seq = onlyShell ? shellSeq : detailSeq;
    selectedSource = onlyShell ? "shell" : "detail";
    pendingUnsequencedRemoval = null;
    if (
      candidate !== undefined &&
      previous.removedAtSequence !== null &&
      seq !== undefined &&
      seq <= previous.removedAtSequence
    ) {
      selectedSummary = undefined;
      selectedSeq = previous.removedAtSequence;
    } else {
      selectedSummary = candidate;
      selectedSeq = seq;
    }
  } else if (detailSeq !== undefined && shellSeq !== undefined) {
    pendingUnsequencedRemoval = null;
    if (shellSeq > detailSeq) {
      selectedSummary = shellSummary;
      selectedSource = "shell";
      selectedSeq = shellSeq;
    } else {
      selectedSummary = detailSummary;
      selectedSource = "detail";
      selectedSeq = detailSeq;
    }
    if (
      selectedSummary !== undefined &&
      previous.removedAtSequence !== null &&
      selectedSeq <= previous.removedAtSequence
    ) {
      selectedSummary = undefined;
      selectedSeq = previous.removedAtSequence;
    }
  } else {
    const shellRemoved = previous.shell?.present === true && shellSummary === undefined;
    const detailRemoved = previous.detail?.present === true && detailSummary === undefined;
    if (detailSummary === undefined && shellSummary === undefined) {
      pendingUnsequencedRemoval = null;
    } else if (
      shellRemoved &&
      detailSummary !== undefined &&
      detailKey === previous.detail?.summaryKey
    ) {
      pendingUnsequencedRemoval = {
        by: "shell",
        supersededSummaryKey: detailKey,
        supersededRevision: detailSummary.revision,
      };
    } else if (
      detailRemoved &&
      shellSummary !== undefined &&
      shellKey === previous.shell?.summaryKey
    ) {
      pendingUnsequencedRemoval = {
        by: "detail",
        supersededSummaryKey: shellKey,
        supersededRevision: shellSummary.revision,
      };
    } else if (pendingUnsequencedRemoval !== null) {
      if (pendingUnsequencedRemoval.by === "shell") {
        if (
          shellSummary !== undefined ||
          (detailSummary !== undefined &&
            detailKey !== pendingUnsequencedRemoval.supersededSummaryKey &&
            (pendingUnsequencedRemoval.supersededRevision === null ||
              detailSummary.revision > pendingUnsequencedRemoval.supersededRevision))
        ) {
          pendingUnsequencedRemoval = null;
        }
      } else if (
        detailSummary !== undefined ||
        (shellSummary !== undefined &&
          shellKey !== pendingUnsequencedRemoval.supersededSummaryKey &&
          (pendingUnsequencedRemoval.supersededRevision === null ||
            shellSummary.revision > pendingUnsequencedRemoval.supersededRevision))
      ) {
        pendingUnsequencedRemoval = null;
      }
    }

    if (pendingUnsequencedRemoval !== null) {
      selectedSummary = undefined;
      selectedSource = pendingUnsequencedRemoval.by;
      selectedSeq = pendingUnsequencedRemoval.by === "shell" ? shellSeq : detailSeq;
    } else if (
      detailSummary !== undefined &&
      shellSummary !== undefined &&
      shellSummary.revision > detailSummary.revision
    ) {
      selectedSummary = shellSummary;
      selectedSource = "shell";
      selectedSeq = shellSeq;
    } else {
      selectedSummary = detailSummary;
      selectedSource = "detail";
      selectedSeq = detailSeq;
    }
  }

  const present = selectedSummary !== undefined;
  const hasObservedSummary = previous.observation.hasObservedSummary || present;
  const removedNow = previous.observation.present && !present;
  const removalCount = removedNow
    ? previous.observation.removalCount + 1
    : previous.observation.removalCount;
  const removedAtSequence = present
    ? null
    : removedNow
      ? (selectedSeq ?? previous.removedAtSequence)
      : previous.removedAtSequence;
  const versionKey =
    selectedSummary !== undefined
      ? `present:${formatPolicySummaryKey(selectedSummary)}`
      : hasObservedSummary
        ? `removed:${removalCount}`
        : "absent:0";

  const observation =
    previous.observation.versionKey === versionKey &&
    previous.observation.present === present &&
    previous.observation.hasObservedSummary === hasObservedSummary &&
    previous.observation.removalCount === removalCount
      ? previous.observation
      : {
          summary: selectedSummary,
          present,
          source: selectedSource,
          hasObservedSummary,
          removalCount,
          versionKey,
        };

  return {
    observation,
    detail:
      detail === null ? null : { present: detailSummary !== undefined, summaryKey: detailKey },
    shell: shell === null ? null : { present: shellSummary !== undefined, summaryKey: shellKey },
    removedAtSequence,
    pendingUnsequencedRemoval,
  };
}

export type TeamHostWorkspacePhase =
  | "available"
  | "connecting"
  | "connected"
  | "offline"
  | "retrying"
  | "denied"
  | "proof-invalid"
  | "relay-internal"
  | "unavailable";

type TeamHostSendResult = "sent" | "unavailable" | "unconfirmed";

export interface TeamHostWorkspaceView {
  readonly key: number;
  readonly label: string;
  readonly teamLabel: string | null;
  readonly phase: TeamHostWorkspacePhase;
  readonly canSend: boolean;
  readonly shell: Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ShellSnapshot | null, unknown>>;
  readonly thread: (
    id: ThreadId,
  ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ThreadProjection | null, unknown>>;
  readonly tools: (id: ThreadId, expanded: boolean) => Atom.Atom<ThreadToolsReadState>;
  readonly toolsSummary: (id: ThreadId) => Atom.Atom<ToolkitPolicySummaryObservation>;
  readonly send:
    | ((
        thread: OrchestrationV2ThreadProjection["thread"],
        message: string,
      ) => Promise<TeamHostSendResult>)
    | null;
}

export const sendTeamHostMessage = Effect.fn("teamHostWorkspace.sendMessage")(function* (
  handle: TeamHostConnection,
  input: {
    readonly thread: OrchestrationV2ThreadProjection["thread"];
    readonly text: string;
    readonly creationSource: "web" | "mobile";
    readonly generation: number;
  },
) {
  let outcome: TeamHostSendResult = "unavailable";
  yield* handle
    .run(
      Effect.gen(function* () {
        const supervisor = yield* EnvironmentSupervisor;
        const session = yield* currentSession();
        const prepared = Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.prepared));
        const access = prepared?.httpAuthorization;
        if (
          supervisor.target._tag !== "TeamHostConnectionTarget" ||
          access?._tag !== "TeamHost" ||
          !access.permissions.includes(AuthOrchestrationReadScope) ||
          !access.permissions.includes(AuthOrchestrationOperateScope)
        )
          return;

        const random = yield* SecureRandom.SecureRandom;
        const commandId = CommandId.make(yield* random.uuidV4());
        const messageId = MessageId.make(yield* random.uuidV4());
        const observer = yield* EnvironmentRpcRequestObserver;
        const isCurrentLease = () => {
          const state = SubscriptionRef.getUnsafe(supervisor.state);
          return (
            state.phase === "connected" &&
            state.generation === input.generation &&
            Option.getOrUndefined(SubscriptionRef.getUnsafe(supervisor.session)) === session &&
            Option.getOrUndefined(SubscriptionRef.getUnsafe(supervisor.prepared)) === prepared
          );
        };
        if (!isCurrentLease()) return;

        // Pin the RPC to the checked lease. Team-host servers support dispatch with an inline mode.
        outcome = yield* requestInSession(session, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
          type: "message.dispatch",
          commandId,
          messageId,
          createdBy: "user",
          creationSource: input.creationSource,
          threadId: input.thread.id,
          text: input.text,
          attachments: [],
          interactionMode: input.thread.interactionMode,
          deliveryIntent: "auto",
          dispatchMode: { type: "start_immediately" },
        }).pipe(
          Effect.provideService(EnvironmentRpcRequestObserver, {
            observe: (request) =>
              observer.observe(request).pipe(
                Effect.tap((complete) =>
                  Effect.suspend(() => {
                    if (!isCurrentLease()) return complete.pipe(Effect.andThen(Effect.interrupt));
                    outcome = "unconfirmed";
                    return Effect.void;
                  }),
                ),
              ),
          }),
          Effect.timeout("60 seconds"),
          Effect.as("sent" as const),
          Effect.catchTags({
            EnvironmentAuthorizationError: () => Effect.succeed("unavailable" as const),
          }),
        );
      }),
    )
    .pipe(Effect.exit);
  return outcome;
});

export const teamHostShell = subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeShell, {}).pipe(
  Stream.scan(
    (): OrchestrationV2ShellSnapshot | null => null,
    (snapshot, item) =>
      item.kind === "snapshot"
        ? mergeShellSnapshotProjects(
            snapshot,
            item.snapshot,
            item.resolvedRepositoryIdentityRoots === undefined
              ? undefined
              : { resolvedRepositoryIdentityRoots: item.resolvedRepositoryIdentityRoots },
          )
        : snapshot && "sequence" in item
          ? applyShellStreamEvent(snapshot, item)
          : snapshot,
  ),
  Stream.changes,
);

interface TeamHostThreadState {
  readonly projection: OrchestrationV2ThreadProjection | null;
  readonly sequence: number;
}

export const teamHostThreadState = (threadId: ThreadId) =>
  subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeThread, {
    threadId,
    acceptBoundedSnapshot: true,
  }).pipe(
    Stream.scan(
      (): TeamHostThreadState => ({ projection: null, sequence: 0 }),
      (current, item) => {
        if (item.kind === "snapshot") {
          return {
            projection: item.projection,
            sequence: Math.max(current.sequence, item.snapshotSequence),
          };
        }
        if (item.kind === "event") {
          return {
            projection: applyOrchestrationV2ProjectionEvent(current.projection, item.event, {
              partialTimeline: true,
            }),
            sequence: Math.max(current.sequence, item.sequence),
          };
        }
        if (item.kind === "unknown-event") {
          return {
            ...current,
            sequence: Math.max(current.sequence, item.sequence),
          };
        }
        return current;
      },
    ),
    Stream.changesWith(
      (left, right) => left.projection === right.projection && left.sequence === right.sequence,
    ),
  );

/** Lease-bound read stream pinned to the captured session and prepared authorization. */
function teamHostThreadTools(
  threadId: ThreadId,
  readThreadTools?: TeamHostThreadToolsReader,
  options?: {
    readonly expectedLease?: TeamHostLeaseIdentity;
    readonly expectedSummaryVersionKey?: string;
    readonly readCurrentSummaryVersionKey?: () => string;
  },
): Stream.Stream<ThreadToolsReadState, never, EnvironmentSupervisor> {
  return Stream.unwrap(
    Effect.gen(function* () {
      const supervisor = yield* EnvironmentSupervisor;
      const state = yield* SubscriptionRef.get(supervisor.state);
      const session = Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.session));
      const prepared = Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.prepared));
      const access = prepared?.httpAuthorization;
      if (
        supervisor.target._tag !== "TeamHostConnectionTarget" ||
        state.phase !== "connected" ||
        session === undefined ||
        prepared === undefined ||
        access?._tag !== "TeamHost"
      ) {
        return Stream.succeed<ThreadToolsReadState>({ status: "loading" });
      }
      if (
        options?.expectedLease !== undefined &&
        (state.generation !== options.expectedLease.generation ||
          access.expiresAtEpochMs !== options.expectedLease.expiresAtEpochMs ||
          access.permissions.length !== options.expectedLease.permissions.length ||
          !access.permissions.every(
            (scope, index) => scope === options.expectedLease!.permissions[index],
          ))
      ) {
        return Stream.succeed<ThreadToolsReadState>({ status: "loading" });
      }
      if (!(yield* Effect.isSuccess(access.valid))) {
        return Stream.succeed<ThreadToolsReadState>({ status: "loading" });
      }
      if (!access.permissions.includes(AuthOrchestrationReadScope)) {
        return Stream.succeed<ThreadToolsReadState>({ status: "forbidden" });
      }
      const isSummaryCurrent = () =>
        options?.expectedSummaryVersionKey === undefined ||
        options.readCurrentSummaryVersionKey === undefined ||
        options.readCurrentSummaryVersionKey() === options.expectedSummaryVersionKey;
      const isCurrentLease = Effect.gen(function* () {
        if (!isSummaryCurrent()) return false;
        const currentState = yield* SubscriptionRef.get(supervisor.state);
        const currentSessionValue = Option.getOrUndefined(
          yield* SubscriptionRef.get(supervisor.session),
        );
        const currentPrepared = Option.getOrUndefined(
          yield* SubscriptionRef.get(supervisor.prepared),
        );
        return (
          currentState.phase === "connected" &&
          currentState.generation === state.generation &&
          currentSessionValue === session &&
          currentPrepared === prepared &&
          (yield* Effect.isSuccess(access.valid))
        );
      });
      const leaseEnded = Effect.raceFirst(
        access.ended === undefined ? Effect.never : access.ended.pipe(Effect.ignore),
        session.closed === undefined ? Effect.never : session.closed.pipe(Effect.ignore),
      );
      const raceWithLease = <A>(effect: Effect.Effect<A, never, EnvironmentSupervisor>) =>
        Effect.raceFirst(
          effect.pipe(Effect.map((value) => ({ _tag: "value" as const, value }))),
          leaseEnded.pipe(Effect.as({ _tag: "ended" as const })),
        );

      return Stream.concat(
        Stream.succeed<ThreadToolsReadState>({ status: "loading" }),
        Stream.fromEffect(
          Effect.gen(function* () {
            const configRace = yield* raceWithLease(session.initialConfig.pipe(Effect.option));
            if (configRace._tag === "ended" || !(yield* isCurrentLease)) {
              return { status: "loading" } satisfies ThreadToolsReadState;
            }
            if (Option.isNone(configRace.value)) {
              return { status: "error", reason: "unavailable" } satisfies ThreadToolsReadState;
            }
            const capabilities: ThreadToolsReadCapabilities = Option.getOrElse(
              decodeReadCapabilities(configRace.value.value.environment.capabilities),
              (): ThreadToolsReadCapabilities => ({}),
            );
            if (capabilities.threadToolsReadVersion !== 1) {
              return { status: "unsupported" } satisfies ThreadToolsReadState;
            }
            const reader = readThreadTools ?? defaultTeamHostReadThreadTools;
            const readRace = yield* raceWithLease(
              reader({
                threadId,
                capabilities,
                session,
                prepared,
                authorization: access,
              }),
            );
            if (readRace._tag === "ended" || !(yield* isCurrentLease)) {
              return { status: "loading" } satisfies ThreadToolsReadState;
            }
            return readRace.value;
          }),
        ),
      );
    }),
  );
}

/** Handle- and lease-bound Tools stream on `handle.follow`; clears on access loss or replacement. */
export function followTeamHostThreadTools(
  handle: TeamHostConnection,
  threadId: ThreadId,
  options?: {
    readonly expectedLease?: TeamHostLeaseIdentity;
    readonly expectedSummaryVersionKey?: string;
    readonly readCurrentSummaryVersionKey?: () => string;
    readonly readThreadTools?: TeamHostThreadToolsReader;
  },
): Stream.Stream<ThreadToolsReadState> {
  const expectedLease = options?.expectedLease;
  return handle.state.pipe(
    Stream.map((state) => ({
      closed: state.closed,
      lease: extractTeamHostLease(state),
    })),
    Stream.changesWith(
      (left, right) => left.closed === right.closed && sameTeamHostLease(left.lease, right.lease),
    ),
    Stream.switchMap(({ closed, lease }) => {
      if (closed) {
        return Stream.succeed<ThreadToolsReadState>({ status: "error", reason: "unavailable" });
      }
      if (lease === null) {
        return Stream.succeed<ThreadToolsReadState>({ status: "loading" });
      }
      if (expectedLease !== undefined && !sameTeamHostLease(lease, expectedLease)) {
        return Stream.succeed<ThreadToolsReadState>({ status: "loading" });
      }
      if (!lease.permissions.includes(AuthOrchestrationReadScope)) {
        return Stream.succeed<ThreadToolsReadState>({ status: "forbidden" });
      }
      return Stream.concat(
        Stream.succeed<ThreadToolsReadState>({ status: "loading" }),
        handle.follow(
          teamHostThreadTools(threadId, options?.readThreadTools, {
            expectedLease: lease,
            ...(options?.expectedSummaryVersionKey === undefined
              ? {}
              : { expectedSummaryVersionKey: options.expectedSummaryVersionKey }),
            ...(options?.readCurrentSummaryVersionKey === undefined
              ? {}
              : { readCurrentSummaryVersionKey: options.readCurrentSummaryVersionKey }),
          }),
        ),
      );
    }),
  );
}
