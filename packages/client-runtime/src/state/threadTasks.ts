import {
  ORCHESTRATION_V2_WS_METHODS,
  WS_METHODS,
  type EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  type ThreadId,
  type ThreadTaskKey,
  type ThreadTaskLocator,
  type ThreadTaskRequestId,
  type ThreadTaskRowSelectionV1,
  type ThreadTasksAvailability,
  type ThreadTasksFrameV1,
  type ThreadTasksRowV1,
  type ThreadTasksSourceV1,
  type ThreadTasksStopAllV1,
  type ThreadTaskStopSummaryV1,
} from "@t3tools/contracts";
import { queuedRunsInDeliveryOrder } from "@t3tools/shared/queuedRunOrder";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { isRpcClientError, subscribeInSession, subscriptionRetryDelay } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { followStreamInEnvironment } from "./environmentStreams.ts";
import { reuseUnchanged } from "./serverConfigProjection.ts";

type Owner = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
};
type Mode = "direct" | "linked" | "targeted";
type Unavailable = Exclude<ThreadTasksAvailability, "complete">;
type Reset = Extract<ThreadTasksFrameV1, { readonly kind: "reset" }>;
type Rows = Extract<ThreadTasksFrameV1, { readonly kind: "rows" }>;
type Patch = Extract<ThreadTasksFrameV1, { readonly kind: "patch" }>;
type Ready = Extract<ThreadTasksFrameV1, { readonly kind: "ready" }>;
type Entry = Rows["entries"][number];
type Removal = Patch["removes"][number];

type Cut = {
  readonly epoch: string;
  readonly revision: number;
  readonly ownerAvailability: ThreadTasksAvailability;
  readonly rows: ReadonlyMap<ThreadTaskKey, ThreadTasksRowV1>;
  readonly sources: ReadonlyMap<ThreadTaskKey, ThreadTasksSourceV1>;
  readonly receipts: ReadonlyMap<ThreadTaskRequestId, ThreadTaskStopSummaryV1>;
  readonly stopAll: ThreadTasksStopAllV1 | null;
  readonly complete: boolean;
  readonly ordered: ReadonlyArray<ThreadTasksRowV1>;
  readonly childrenByParent: ReadonlyMap<ThreadTaskKey, ReadonlyArray<ThreadTasksRowV1>>;
};
type Transfer = {
  readonly epoch: string;
  readonly revision: number;
  readonly reset: Reset | null;
  readonly chunks: ReadonlyArray<Rows | Patch>;
};

export type ThreadTasksState = {
  readonly owner: Owner | null;
  readonly mode: Mode;
  readonly connectionId: string | null;
  readonly cut: Cut | null;
  readonly sync:
    | { readonly kind: "loading" }
    | { readonly kind: "receiving"; readonly transfer: Transfer }
    | { readonly kind: "ready" }
    | { readonly kind: "unavailable"; readonly reason: Unavailable };
};

export type ThreadTasksEvent =
  | {
      readonly kind: "connect";
      readonly connectionId: string;
      readonly owner: Owner;
      readonly mode: Mode;
      readonly retainCut?: boolean;
    }
  | {
      readonly kind: "unavailable";
      readonly connectionId: string;
      readonly reason: Unavailable;
    }
  | {
      readonly kind: "frame";
      readonly connectionId: string;
      readonly frame: ThreadTasksFrameV1;
    };

export const initialThreadTasksState: ThreadTasksState = {
  owner: null,
  mode: "direct",
  connectionId: null,
  cut: null,
  sync: { kind: "loading" },
};

const rowOrder = {
  run: 0,
  request: 1,
  tool: 2,
  queue: 3,
  completionWake: 4,
  background: 5,
  native: 6,
  child: 7,
  delegate: 8,
  watch: 9,
  schedule: 10,
} as const satisfies Record<ThreadTasksRowV1["kind"], number>;

function indexRows(rows: ReadonlyMap<ThreadTaskKey, ThreadTasksRowV1>) {
  const childrenByParent = new Map<ThreadTaskKey, ThreadTasksRowV1[]>();
  const roots: ThreadTasksRowV1[] = [];
  const queued: Extract<ThreadTasksRowV1, { readonly kind: "queue" }>[] = [];
  for (const row of rows.values()) {
    if (row.kind === "queue") {
      queued.push(row);
      continue;
    }
    const parent =
      "parentKey" in row && row.parentKey !== undefined ? rows.get(row.parentKey) : undefined;
    if (
      parent !== undefined &&
      parent.sourceKey === row.sourceKey &&
      ((row.kind === "request" && (parent.kind === "run" || parent.kind === "child")) ||
        (row.kind === "delegate" && parent.kind === "child"))
    ) {
      const group = childrenByParent.get(parent.key);
      if (group === undefined) childrenByParent.set(parent.key, [row]);
      else group.push(row);
    } else {
      roots.push(row);
    }
  }
  const deliveryOrder = queuedRunsInDeliveryOrder(
    queued,
    (row) => row.origin === "delegatedCompletion",
  );
  const ordered = [...roots, ...deliveryOrder].sort(
    (left, right) => rowOrder[left.kind] - rowOrder[right.kind],
  );
  return { ordered, childrenByParent };
}

const entryKey = (entry: Entry): string => {
  switch (entry.kind) {
    case "row":
      return entry.row.key;
    case "source":
      return entry.source.key;
    case "receipt":
      return entry.receipt.operationId;
  }
};

function commitCut(state: ThreadTasksState, transfer: Transfer, ready: Ready): Cut | null {
  if (
    ready.finalChunkIndex !== (transfer.chunks.length === 0 ? null : transfer.chunks.length - 1) ||
    (transfer.reset !== null && ready.totalCount !== transfer.reset.totalCount)
  )
    return null;

  const base = transfer.reset === null ? state.cut : null;
  const ownerAvailability = transfer.reset?.ownerAvailability ?? base?.ownerAvailability;
  if (ownerAvailability === undefined) return null;
  const rows = new Map(base?.rows);
  const sources = new Map(base?.sources);
  const receipts = new Map(base?.receipts);
  const touched = new Set<string>();
  const touch = (kind: Entry["kind"], key: string) => {
    const identity = `${kind}:${key}`;
    if (touched.has(identity)) return false;
    touched.add(identity);
    return true;
  };
  const remove = ({ kind, key }: Removal) => {
    if (!touch(kind, key)) return false;
    switch (kind) {
      case "row":
        return rows.delete(key);
      case "source":
        return sources.delete(key);
      case "receipt":
        return receipts.delete(key);
    }
  };
  for (const chunk of transfer.chunks) {
    const entries = chunk.kind === "rows" ? chunk.entries : chunk.upserts;
    for (const entry of entries) {
      const key = entryKey(entry);
      if (!touch(entry.kind, key)) return null;
      switch (entry.kind) {
        case "row": {
          const row = entry.row;
          if (state.mode === "linked" && row.control.kind === "row") return null;
          rows.set(key, reuseUnchanged(state.cut?.rows.get(key), row));
          break;
        }
        case "source":
          sources.set(key, reuseUnchanged(state.cut?.sources.get(key), entry.source));
          break;
        case "receipt": {
          const previous = state.cut?.receipts.get(key);
          if (previous !== undefined && previous.revision > entry.receipt.revision) return null;
          receipts.set(key, reuseUnchanged(previous, entry.receipt));
          break;
        }
      }
    }
    if (chunk.kind === "patch" && !chunk.removes.every(remove)) return null;
  }
  if (rows.size !== ready.totalCount) return null;

  const sameRows =
    base !== null &&
    rows.size === base.rows.size &&
    [...rows].every(([key, row]) => base.rows.get(key) === row);
  const complete =
    ownerAvailability === "complete" &&
    [...sources.values()].every((source) => source.availability === "complete") &&
    [...rows.values()].every((row) => row.sourceKey === undefined || sources.has(row.sourceKey));
  return {
    epoch: ready.epoch,
    revision: ready.revision,
    ownerAvailability,
    rows: sameRows ? base.rows : rows,
    sources,
    receipts,
    stopAll: state.mode === "direct" ? (ready.stopAll ?? null) : null,
    complete,
    ...(sameRows
      ? { ordered: base.ordered, childrenByParent: base.childrenByParent }
      : indexRows(rows)),
  };
}

function unavailable(state: ThreadTasksState, reason: Unavailable): ThreadTasksState {
  return {
    ...state,
    cut: reason === "offline" || reason === "incomplete" ? state.cut : null,
    sync: { kind: "unavailable", reason },
  };
}

function receiveFrame(state: ThreadTasksState, frame: ThreadTasksFrameV1): ThreadTasksState {
  if (state.sync.kind === "unavailable") return state;
  const transfer = state.sync.kind === "receiving" ? state.sync.transfer : null;
  const previous = state.sync.kind === "ready" || transfer?.reset === null ? state.cut : null;
  const epoch = transfer?.epoch ?? previous?.epoch;
  if (epoch !== undefined && frame.epoch !== epoch) return state;
  if (previous !== null && frame.revision <= previous.revision) return state;

  if (frame.kind === "reset") {
    if (transfer !== null) return unavailable(state, "incomplete");
    return {
      ...state,
      sync: {
        kind: "receiving",
        transfer: { epoch: frame.epoch, revision: frame.revision, reset: frame, chunks: [] },
      },
    };
  }
  if (frame.kind === "patch" && transfer === null) {
    if (previous === null || frame.baseRevision !== previous.revision || frame.index !== 0)
      return unavailable(state, "incomplete");
    return {
      ...state,
      sync: {
        kind: "receiving",
        transfer: { epoch: frame.epoch, revision: frame.revision, reset: null, chunks: [frame] },
      },
    };
  }
  if (transfer === null || frame.revision !== transfer.revision)
    return unavailable(state, "incomplete");

  if (frame.kind === "ready") {
    const cut = commitCut(state, transfer, frame);
    return cut === null
      ? unavailable(state, "incomplete")
      : { ...state, cut, sync: { kind: "ready" } };
  }
  if (
    frame.index !== transfer.chunks.length ||
    (frame.kind === "rows" && transfer.reset === null) ||
    (frame.kind === "patch" &&
      (transfer.reset !== null || frame.baseRevision !== state.cut?.revision))
  )
    return unavailable(state, "incomplete");
  return {
    ...state,
    sync: { kind: "receiving", transfer: { ...transfer, chunks: [...transfer.chunks, frame] } },
  };
}

export function reduceThreadTasks(
  state: ThreadTasksState,
  event: ThreadTasksEvent,
): ThreadTasksState {
  if (event.kind === "connect") {
    const keep =
      event.retainCut === true &&
      state.mode === event.mode &&
      state.owner?.environmentId === event.owner.environmentId &&
      state.owner.threadId === event.owner.threadId;
    return {
      owner: event.owner,
      connectionId: event.connectionId,
      mode: event.mode,
      cut: keep ? state.cut : null,
      sync: { kind: "loading" },
    };
  }
  if (event.connectionId !== state.connectionId) return state;
  return event.kind === "unavailable"
    ? unavailable(state, event.reason)
    : receiveFrame(state, event.frame);
}

const noChildren: Cut["childrenByParent"] = new Map();
const noSources: Cut["sources"] = new Map();
const noReceipts: Cut["receipts"] = new Map();
const noRows: Cut["ordered"] = [];

export function selectThreadTasks(state: ThreadTasksState) {
  const { cut, sync } = state;
  const ready = sync.kind === "ready";
  const stopAll = ready && cut?.ownerAvailability === "complete" ? cut.stopAll : null;
  return {
    status: sync.kind,
    stale: cut !== null && !ready,
    reason: sync.kind === "unavailable" ? sync.reason : null,
    ownerAvailability: cut?.ownerAvailability ?? null,
    complete: ready && cut?.complete === true,
    rowCount: cut?.rows.size ?? 0,
    receivingCount: sync.kind === "receiving" ? (sync.transfer.reset?.totalCount ?? null) : null,
    rows: cut?.ordered ?? noRows,
    childrenByParent: cut?.childrenByParent ?? noChildren,
    sources: cut?.sources ?? noSources,
    receipts: cut?.receipts ?? noReceipts,
    stopAll,
    stopAllAction:
      stopAll === null || state.owner === null
        ? null
        : {
            ...state.owner,
            selection: { kind: "all" as const, actionSetStamp: stopAll.actionSetStamp },
          },
  };
}

export function selectThreadTaskAction(
  state: ThreadTasksState,
  key: ThreadTaskKey,
): (Owner & { readonly selection: ThreadTaskRowSelectionV1 }) | null {
  const { cut, owner, mode, sync } = state;
  if (
    mode === "linked" ||
    sync.kind !== "ready" ||
    owner === null ||
    cut?.ownerAvailability !== "complete"
  )
    return null;
  const row = cut.rows.get(key);
  return row?.control.kind === "row" &&
    (row.sourceKey === undefined || cut.sources.get(row.sourceKey)?.availability === "complete")
    ? { ...owner, selection: row.control }
    : null;
}

/** @public Target specification for the opt-in Tasks subscription atom. */
export type ThreadTasksSubscriptionTarget =
  | {
      readonly mode: "direct";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
    }
  | {
      readonly mode: "targeted";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly targets: ReadonlyArray<ThreadTaskLocator>;
    }
  | {
      readonly mode: "linked";
      readonly viaEnvironmentId: EnvironmentId;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
    };

/** @public Destination capabilities gating opt-in Tasks reads before subscribing. */
export type ThreadTasksCapabilities = Pick<
  ExecutionEnvironmentCapabilities,
  "threadTasksV1" | "peerThreadTasksRelayV1"
>;

function hasStringTag(value: unknown, key: string): value is Record<string, string> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Record<string, unknown>)[key] === "string"
  );
}

/** Maps WS/peer Tasks stream failures into closed availability reasons. */
export function mapThreadTasksStreamError(error: unknown): Unavailable {
  if (hasStringTag(error, "_tag")) {
    if (error._tag === "EnvironmentAuthorizationError") return "permission_denied";
    if (error._tag === "ThreadTasksError" && hasStringTag(error, "reason")) {
      switch (error.reason) {
        case "thread_not_found":
          return "not_found";
        case "unsupported":
        case "incompatible":
          return "unsupported";
        default:
          return "offline";
      }
    }
    if (error._tag === "PeerLinkThreadReadError" && hasStringTag(error, "reason")) {
      switch (error.reason) {
        case "incompatible":
          return "unsupported";
        case "expired":
          return "expired";
        case "rejected":
          return "permission_denied";
        case "thread_not_found":
          return "not_found";
        case "disabled":
        case "unknown_link":
        case "unreachable":
          return "offline";
      }
    }
  }
  return "offline";
}

/**
 * Reduces a Tasks frame stream into `ThreadTasksState` transitions. Retains the previous cut on
 * reconnect only on the same still-authorized owner and mode, and drops prior data when access
 * narrows (`permission_denied`, `expired`, `unsupported`, `not_found`).
 */
export function followThreadTasksStream<E, R>(input: {
  readonly owner: Owner;
  readonly mode: Mode;
  readonly connectionId: string;
  readonly initialState?: ThreadTasksState;
  readonly retainCut?: boolean;
  readonly frames: Stream.Stream<ThreadTasksFrameV1, E, R>;
}): Stream.Stream<ThreadTasksState, never, R> {
  return Stream.suspend(() => {
    let state = reduceThreadTasks(input.initialState ?? initialThreadTasksState, {
      kind: "connect",
      connectionId: input.connectionId,
      owner: input.owner,
      mode: input.mode,
      ...(input.retainCut === undefined ? {} : { retainCut: input.retainCut }),
    });
    const emit = (next: ThreadTasksState) => {
      state = next;
      return state;
    };
    return Stream.make(state).pipe(
      Stream.concat(
        input.frames.pipe(
          Stream.map((frame) =>
            emit(
              reduceThreadTasks(state, { kind: "frame", connectionId: input.connectionId, frame }),
            ),
          ),
          Stream.concat(
            Stream.suspend(() =>
              state.sync.kind === "unavailable"
                ? Stream.empty
                : Stream.make(
                    emit(
                      reduceThreadTasks(state, {
                        kind: "unavailable",
                        connectionId: input.connectionId,
                        reason: "offline",
                      }),
                    ),
                  ),
            ),
          ),
          Stream.catch((error) =>
            Stream.make(
              emit(
                reduceThreadTasks(state, {
                  kind: "unavailable",
                  connectionId: input.connectionId,
                  reason: mapThreadTasksStreamError(error),
                }),
              ),
            ),
          ),
        ),
      ),
    );
  });
}

function subscriptionTargetKey(target: ThreadTasksSubscriptionTarget): string {
  switch (target.mode) {
    case "direct":
      return JSON.stringify(["direct", target.environmentId, target.threadId]);
    case "targeted":
      return JSON.stringify(["targeted", target.environmentId, target.threadId, target.targets]);
    case "linked":
      return JSON.stringify([
        "linked",
        target.viaEnvironmentId,
        target.environmentId,
        target.threadId,
      ]);
  }
}

function parseSubscriptionTargetKey(key: string): ThreadTasksSubscriptionTarget {
  const parsed = JSON.parse(key) as
    | ["direct", EnvironmentId, ThreadId]
    | ["targeted", EnvironmentId, ThreadId, ReadonlyArray<ThreadTaskLocator>]
    | ["linked", EnvironmentId, EnvironmentId, ThreadId];
  switch (parsed[0]) {
    case "direct":
      return { mode: "direct", environmentId: parsed[1], threadId: parsed[2] };
    case "targeted":
      return {
        mode: "targeted",
        environmentId: parsed[1],
        threadId: parsed[2],
        targets: parsed[3],
      };
    case "linked":
      return {
        mode: "linked",
        viaEnvironmentId: parsed[1],
        environmentId: parsed[2],
        threadId: parsed[3],
      };
  }
}

const THREAD_TASKS_RETRY_DELAY = Duration.seconds(1);

type SessionAuthorityCheck =
  | { readonly kind: "unsupported" }
  | { readonly kind: "ready"; readonly authorityKey: string | null };

const resolveSessionAuthority = Effect.fn("ThreadTasks.resolveSessionAuthority")(function* (
  supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"],
  session: RpcSession,
  target: ThreadTasksSubscriptionTarget,
  transportEnvId: EnvironmentId,
  externalAuthorityKey: string | null | undefined,
): Effect.fn.Return<SessionAuthorityCheck> {
  const initialConfig = yield* session.initialConfig.pipe(
    Effect.asSome,
    Effect.orElseSucceed(() => Option.none()),
  );
  if (Option.isSome(initialConfig)) {
    const env = initialConfig.value.environment;
    if (env !== undefined) {
      if (env.environmentId !== undefined && env.environmentId !== transportEnvId) {
        return { kind: "ready", authorityKey: null };
      }
      if (env.capabilities !== undefined) {
        const supported =
          target.mode === "linked"
            ? env.capabilities.peerThreadTasksRelayV1 === true
            : env.capabilities.threadTasksV1 === true;
        if (!supported) {
          return { kind: "unsupported" };
        }
      }
    }
  }

  const prepared = yield* SubscriptionRef.get(supervisor.prepared);
  if (Option.isNone(prepared) || prepared.value.environmentId !== transportEnvId) {
    return { kind: "ready", authorityKey: null };
  }

  const conn = prepared.value;
  let routeAuthority: string | null = null;
  if (conn.httpAuthorization === null) {
    routeAuthority =
      conn.target._tag === "PrimaryConnectionTarget"
        ? `primary:${conn.environmentId}:${conn.httpBaseUrl}`
        : null;
  } else {
    switch (conn.httpAuthorization._tag) {
      case "TeamHost": {
        const valid = yield* Effect.isSuccess(conn.httpAuthorization.valid);
        routeAuthority = valid
          ? `teamHost:${conn.environmentId}:${[...conn.httpAuthorization.permissions].sort().join(",")}`
          : null;
        break;
      }
      case "Bearer":
        routeAuthority = `bearer:${conn.environmentId}:${conn.httpAuthorization.token}`;
        break;
      case "Dpop":
        // DPoP scopes can narrow server-side across reconnects; require an explicit verified key.
        routeAuthority =
          externalAuthorityKey !== undefined && externalAuthorityKey !== null
            ? `dpop:${conn.environmentId}:${externalAuthorityKey}`
            : null;
        break;
    }
  }

  if (routeAuthority === null) {
    return { kind: "ready", authorityKey: null };
  }
  if (externalAuthorityKey !== undefined) {
    return {
      kind: "ready",
      authorityKey:
        externalAuthorityKey === null ? null : `${routeAuthority}|${externalAuthorityKey}`,
    };
  }
  return { kind: "ready", authorityKey: routeAuthority };
});

type FailureDisposition =
  | { readonly kind: "retry"; readonly reason: Unavailable; readonly dropCut?: boolean }
  | { readonly kind: "stop"; readonly reason: Unavailable };

function classifyTasksStreamCause(cause: Cause.Cause<unknown>): FailureDisposition {
  const isChunkDecodeDefect =
    cause.reasons.length > 0 &&
    cause.reasons.every((reason) => reason._tag === "Die" && Schema.isSchemaError(reason.defect));
  if (isChunkDecodeDefect) {
    return { kind: "retry", reason: "incomplete" };
  }

  const firstFail = cause.reasons.find((reason) => reason._tag === "Fail");
  if (firstFail !== undefined && firstFail._tag === "Fail") {
    const error = firstFail.error;
    if (isRpcClientError(error)) {
      return { kind: "retry", reason: "offline" };
    }
    if (hasStringTag(error, "_tag")) {
      if (error._tag === "EnvironmentAuthorizationError") {
        return { kind: "stop", reason: "permission_denied" };
      }
      if (error._tag === "ThreadTasksError" && hasStringTag(error, "reason")) {
        switch (error.reason) {
          case "thread_not_found":
            return { kind: "stop", reason: "not_found" };
          case "unsupported":
          case "incompatible":
            return { kind: "stop", reason: "unsupported" };
          case "incomplete":
            return { kind: "retry", reason: "incomplete" };
          default:
            return { kind: "retry", reason: "offline" };
        }
      }
      if (error._tag === "PeerLinkThreadReadError" && hasStringTag(error, "reason")) {
        switch (error.reason) {
          case "incompatible":
            return { kind: "stop", reason: "unsupported" };
          case "expired":
            return { kind: "stop", reason: "expired" };
          case "rejected":
            return { kind: "stop", reason: "permission_denied" };
          case "thread_not_found":
            return { kind: "stop", reason: "not_found" };
          case "disabled":
          case "unknown_link":
            return { kind: "retry", reason: "offline", dropCut: true };
          case "unreachable":
            return { kind: "retry", reason: "offline" };
        }
      }
    }
    return { kind: "retry", reason: mapThreadTasksStreamError(error) };
  }

  return { kind: "retry", reason: "offline" };
}

/**
 * @public Opt-in Tasks subscription atom family (`idleTtlMs: 0`, capability-gated, session-bound).
 */
export function createThreadTasksSubscriptionAtomFamily<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options: {
    readonly capabilitiesAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<ThreadTasksCapabilities | null>;
    readonly authorityKeyAtom?: (environmentId: EnvironmentId) => Atom.Atom<string | null>;
  },
) {
  let nextConnectionOrdinal = 0;
  const allocateConnectionId = () => `tasks:${++nextConnectionOrdinal}`;

  const liveStreamFamily = Atom.family((liveKey: string) => {
    const [key, serializedAuthority] = JSON.parse(liveKey) as [string, string | null | undefined];
    const target = parseSubscriptionTargetKey(key);
    const transportEnvId =
      target.mode === "linked" ? target.viaEnvironmentId : target.environmentId;
    const owner: Owner = { environmentId: target.environmentId, threadId: target.threadId };
    let currentState: ThreadTasksState = initialThreadTasksState;
    let lastVerifiedAuthority: string | null = null;
    const emit = (next: ThreadTasksState) => {
      currentState = next;
      return next;
    };

    const sessionBoundStream = Stream.unwrap(
      Effect.gen(function* () {
        const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;

        return SubscriptionRef.changes(supervisor.session).pipe(
          Stream.switchMap(
            Option.match({
              onNone: () =>
                Stream.suspend(() =>
                  currentState.connectionId !== null && currentState.sync.kind !== "unavailable"
                    ? Stream.make(
                        emit(
                          reduceThreadTasks(currentState, {
                            kind: "unavailable",
                            connectionId: currentState.connectionId,
                            reason: "offline",
                          }),
                        ),
                      )
                    : Stream.empty,
                ),
              onSome: (session) =>
                Stream.unwrap(
                  Effect.gen(function* () {
                    const authorityCheck = yield* resolveSessionAuthority(
                      supervisor,
                      session,
                      target,
                      transportEnvId,
                      serializedAuthority,
                    );
                    if (authorityCheck.kind === "unsupported") {
                      lastVerifiedAuthority = null;
                      const connectionId = allocateConnectionId();
                      const connected = emit(
                        reduceThreadTasks(currentState, {
                          kind: "connect",
                          connectionId,
                          owner,
                          mode: target.mode,
                          retainCut: false,
                        }),
                      );
                      const unsupported = emit(
                        reduceThreadTasks(connected, {
                          kind: "unavailable",
                          connectionId,
                          reason: "unsupported",
                        }),
                      );
                      return Stream.make(unsupported);
                    }

                    const sameAuthority =
                      authorityCheck.authorityKey !== null &&
                      lastVerifiedAuthority !== null &&
                      authorityCheck.authorityKey === lastVerifiedAuthority;
                    lastVerifiedAuthority = authorityCheck.authorityKey;

                    const openAttemptFrames = () =>
                      target.mode === "linked"
                        ? subscribeInSession(session, WS_METHODS.peerLinksSubscribeThreadTasks, {
                            environmentId: target.environmentId,
                            threadId: target.threadId,
                          })
                        : subscribeInSession(
                            session,
                            ORCHESTRATION_V2_WS_METHODS.subscribeThreadTasks,
                            {
                              threadId: target.threadId,
                              ...(target.mode === "targeted"
                                ? { targets: [...target.targets] }
                                : {}),
                            },
                          );

                    let retries = 0;
                    const subscribeAttempt = (
                      isFirstAttempt: boolean,
                    ): Stream.Stream<
                      ThreadTasksState,
                      never,
                      EnvironmentSupervisor.EnvironmentSupervisor
                    > =>
                      Stream.suspend(() => {
                        const connectionId = allocateConnectionId();
                        const retainCut = isFirstAttempt
                          ? sameAuthority && currentState.cut !== null
                          : currentState.cut !== null;
                        const connecting = emit(
                          reduceThreadTasks(currentState, {
                            kind: "connect",
                            connectionId,
                            owner,
                            mode: target.mode,
                            retainCut,
                          }),
                        );
                        const retryLater = () =>
                          Stream.fromEffect(
                            Effect.sleep(
                              subscriptionRetryDelay(THREAD_TASKS_RETRY_DELAY, retries++),
                            ),
                          ).pipe(Stream.drain, Stream.concat(subscribeAttempt(false)));

                        const attemptFrames = openAttemptFrames().pipe(
                          Stream.map((frame) => {
                            const next = emit(
                              reduceThreadTasks(currentState, {
                                kind: "frame",
                                connectionId,
                                frame,
                              }),
                            );
                            if (next.sync.kind === "ready") {
                              retries = 0;
                            }
                            return next;
                          }),
                          Stream.takeUntil(
                            (next) =>
                              next.sync.kind === "unavailable" && next.sync.reason === "incomplete",
                          ),
                          Stream.concat(
                            Stream.suspend(() => {
                              if (
                                currentState.sync.kind === "unavailable" &&
                                currentState.sync.reason === "incomplete"
                              ) {
                                return retryLater();
                              }
                              const offline =
                                currentState.sync.kind === "unavailable"
                                  ? Stream.empty
                                  : Stream.make(
                                      emit(
                                        reduceThreadTasks(currentState, {
                                          kind: "unavailable",
                                          connectionId,
                                          reason: "offline",
                                        }),
                                      ),
                                    );
                              return offline.pipe(Stream.concat(retryLater()));
                            }),
                          ),
                          Stream.catchCause((cause) => {
                            const disposition = classifyTasksStreamCause(cause);
                            let nextState: ThreadTasksState;
                            if (disposition.kind === "retry" && disposition.dropCut === true) {
                              const resetConnectionId = allocateConnectionId();
                              const cleared = emit(
                                reduceThreadTasks(currentState, {
                                  kind: "connect",
                                  connectionId: resetConnectionId,
                                  owner,
                                  mode: target.mode,
                                  retainCut: false,
                                }),
                              );
                              nextState = emit(
                                reduceThreadTasks(cleared, {
                                  kind: "unavailable",
                                  connectionId: resetConnectionId,
                                  reason: disposition.reason,
                                }),
                              );
                            } else {
                              nextState = emit(
                                reduceThreadTasks(currentState, {
                                  kind: "unavailable",
                                  connectionId,
                                  reason: disposition.reason,
                                }),
                              );
                            }
                            return disposition.kind === "stop"
                              ? Stream.make(nextState)
                              : Stream.make(nextState).pipe(Stream.concat(retryLater()));
                          }),
                        );

                        return Stream.make(connecting).pipe(Stream.concat(attemptFrames));
                      });

                    return subscribeAttempt(true);
                  }),
                ),
            }),
          ),
        );
      }),
    );

    return runtime
      .atom(followStreamInEnvironment(transportEnvId, sessionBoundStream))
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tasks:live:${liveKey}`));
  });

  const gatedFamily = Atom.family((key: string) => {
    const target = parseSubscriptionTargetKey(key);
    const transportEnvId =
      target.mode === "linked" ? target.viaEnvironmentId : target.environmentId;
    const owner: Owner = { environmentId: target.environmentId, threadId: target.threadId };

    return Atom.make((get): ThreadTasksState => {
      const capabilities = get(options.capabilitiesAtom(transportEnvId));
      const externalAuthority =
        options.authorityKeyAtom === undefined
          ? undefined
          : get(options.authorityKeyAtom(transportEnvId));
      const loading = reduceThreadTasks(initialThreadTasksState, {
        kind: "connect",
        connectionId: "pending",
        owner,
        mode: target.mode,
      });
      if (capabilities === null) return loading;
      const supported =
        target.mode === "linked"
          ? capabilities.peerThreadTasksRelayV1 === true
          : capabilities.threadTasksV1 === true;
      if (!supported) {
        return reduceThreadTasks(loading, {
          kind: "unavailable",
          connectionId: "pending",
          reason: "unsupported",
        });
      }
      const result = get(liveStreamFamily(JSON.stringify([key, externalAuthority])));
      if (AsyncResult.isSuccess(result)) return result.value;
      if (AsyncResult.isFailure(result)) {
        return reduceThreadTasks(loading, {
          kind: "unavailable",
          connectionId: "pending",
          reason: "offline",
        });
      }
      return loading;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-tasks:${key}`));
  });

  return (target: ThreadTasksSubscriptionTarget): Atom.Atom<ThreadTasksState> =>
    gatedFamily(subscriptionTargetKey(target));
}
