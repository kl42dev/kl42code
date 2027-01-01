import {
  type AuthEnvironmentScope,
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import { RelayEnvironmentEndpointFailure } from "@t3tools/contracts/relay";
import { TeamHostProfile } from "@t3tools/contracts/teamHostAccess";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HttpMethod } from "effect/http";

import { MarkedText } from "../errors/translatable.ts";

const ConnectionTargetBase = {
  environmentId: EnvironmentId,
  label: Schema.String,
};

export class PrimaryConnectionTarget extends Schema.TaggedClass<PrimaryConnectionTarget>()(
  "PrimaryConnectionTarget",
  {
    ...ConnectionTargetBase,
    httpBaseUrl: Schema.String,
    wsBaseUrl: Schema.String,
  },
) {}

export class BearerConnectionTarget extends Schema.TaggedClass<BearerConnectionTarget>()(
  "BearerConnectionTarget",
  {
    ...ConnectionTargetBase,
    connectionId: Schema.String,
  },
) {}

export class RelayConnectionTarget extends Schema.TaggedClass<RelayConnectionTarget>()(
  "RelayConnectionTarget",
  {
    ...ConnectionTargetBase,
  },
) {}

export class SshConnectionTarget extends Schema.TaggedClass<SshConnectionTarget>()(
  "SshConnectionTarget",
  {
    ...ConnectionTargetBase,
    connectionId: Schema.String,
  },
) {}

/**
 * One approved address of a host that a team shares with one Connect account. It says which grant
 * to ask a lease for and never holds a credential.
 */
export class TeamHostConnectionTarget extends Schema.TaggedClass<TeamHostConnectionTarget>()(
  "TeamHostConnectionTarget",
  {
    ...ConnectionTargetBase,
    origin: Schema.String,
    relayOrigin: Schema.String,
    accountId: Schema.String,
    teamId: Schema.String,
    teamName: Schema.String,
    enrollmentId: Schema.String,
    approvalId: Schema.NullOr(Schema.String),
    grantId: Schema.String,
    /** The access of the last lease, or of the grant before the first one. */
    profile: Schema.Union([TeamHostProfile, Schema.Literal("full-access")]),
  },
) {}

export const ConnectionTarget = Schema.Union([
  PrimaryConnectionTarget,
  BearerConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
  TeamHostConnectionTarget,
]);
export type ConnectionTarget = typeof ConnectionTarget.Type;

/** A saved team route bound to the signed-in account, which alone can lease access over it. */
export interface LiveTeamHostConnectionTarget extends TeamHostConnectionTarget {
  readonly probe: Effect.Effect<"answered" | "silent">;
  readonly prepare: Effect.Effect<PreparedConnection, ConnectionAttemptError>;
  readonly deny: (error: ConnectionBlockedError) => Effect.Effect<void>;
}

export type RuntimeConnectionTarget = ConnectionTarget | LiveTeamHostConnectionTarget;

export const isLiveTeamHostTarget = (
  target: RuntimeConnectionTarget,
): target is LiveTeamHostConnectionTarget => "prepare" in target;

/**
 * Whether the host gives this connection only a team's fixed set of calls. Every limit on a share
 * asks here, so an access level without them takes the ordinary path by changing this one answer.
 */
export const isLimitedTeamHost = (target: RuntimeConnectionTarget): boolean =>
  target._tag === "TeamHostConnectionTarget" && target.profile !== "full-access";

export const PersistedConnectionTarget = Schema.Union([
  BearerConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
]);
export type PersistedConnectionTarget = typeof PersistedConnectionTarget.Type;

export type NetworkStatus = "unknown" | "offline" | "online";

export const ConnectionTransientReason = Schema.Literals([
  "network",
  "timeout",
  "transport",
  "endpoint-unavailable",
  "relay-unavailable",
  "remote-unavailable",
  "session-pending",
  "approval-pending",
  "connect-pending",
]);
export type ConnectionTransientReason = typeof ConnectionTransientReason.Type;

export const ConnectionBlockedReason = Schema.Literals([
  "authentication",
  "configuration",
  "permission",
  "unsupported",
]);
export type ConnectionBlockedReason = typeof ConnectionBlockedReason.Type;

/** A part of the path to an environment: this device, T3 Connect, the host's tunnel, or T3 Code on the host. */
export const ConnectionHop = Schema.Literals(["device", "relay", "tunnel", "server"]);
export type ConnectionHop = typeof ConnectionHop.Type;

/** The relay's endpoint failures plus the causes the client can name from other errors. */
export const ConnectionFailureCause = Schema.Literals([
  ...RelayEnvironmentEndpointFailure.literals,
  "clock_skew",
  "not_linked",
  "proof_invalid",
  "relay_error",
  "tunnel_pending",
  "tunnel_not_enabled",
  "approval_pending",
]);
export type ConnectionFailureCause = typeof ConnectionFailureCause.Type;

/**
 * Where and why a failure happened, when the code that saw it knows. See
 * `presentConnectionDiagnosis`. `via` names the route when the hop alone does
 * not: T3 Code on the host can fail behind the tunnel or on a direct route.
 */
const ConnectionFailureFields = {
  hop: Schema.optionalKey(ConnectionHop),
  via: Schema.optionalKey(Schema.Literals(["relay", "direct"])),
  failureCause: Schema.optionalKey(ConnectionFailureCause),
  httpStatus: Schema.optionalKey(Schema.Number),
};

export class ConnectionTransientError extends Schema.TaggedError<ConnectionTransientError>()(
  "ConnectionTransientError",
  {
    reason: ConnectionTransientReason,
    detail: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    traceId: Schema.optionalKey(Schema.String),
    /** The code this device shows while the host decides whether to trust it. */
    verificationCode: Schema.optionalKey(Schema.String),
    ...ConnectionFailureFields,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class ConnectionBlockedError extends Schema.TaggedError<ConnectionBlockedError>()(
  "ConnectionBlockedError",
  {
    reason: ConnectionBlockedReason,
    detail: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    traceId: Schema.optionalKey(Schema.String),
    ...ConnectionFailureFields,

    serverUpdateRequired: Schema.optionalKey(Schema.Boolean),
    tryAlternateRoute: Schema.optionalKey(Schema.Literal(true)),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type ConnectionAttemptError = ConnectionTransientError | ConnectionBlockedError;

export const DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS = 60_000;

export const dpopRenewalDelay = (remainingMs: number) =>
  Math.max(
    remainingMs > 0 ? 5_000 : DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS,
    remainingMs - DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS,
  );

export interface TeamHostHttpAuthorization {
  readonly _tag: "TeamHost";
  readonly permissions: ReadonlyArray<AuthEnvironmentScope>;
  readonly expiresAtEpochMs: number;
  readonly valid: Effect.Effect<void, ConnectionAttemptError>;
  readonly ended: Effect.Effect<never, ConnectionAttemptError>;
  readonly release: Effect.Effect<void>;
  readonly deny: (error: ConnectionBlockedError) => Effect.Effect<void>;
  /** Drops leases the host no longer takes. The next connection asks for the access again. */
  readonly expire: Effect.Effect<void>;
  readonly request: <A, E, R>(
    method: HttpMethod.HttpMethod,
    url: string,
    send: (headers: {
      readonly authorization: string;
      readonly dpop: string;
    }) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ConnectionAttemptError, R>;
}

export type PreparedHttpAuthorization =
  | {
      readonly _tag: "Bearer";
      readonly token: string;
    }
  | {
      readonly _tag: "Dpop";
      readonly accessToken: string;
      readonly expiresAtEpochMs: number;
      /** Set when the token renews directly with the host instead of through T3 Connect. */
      readonly directConnection?: DirectDpopConnection;
    }
  | TeamHostHttpAuthorization;

export interface DirectDpopConnection {
  /** The credential store key. */
  readonly connectionId: string;
  readonly httpBaseUrl: string;
}

/** Rises when an environment's cached data is cleared, so nothing read before that is kept. */
export interface CacheEpoch {
  current: number;
}

export interface PreparedConnection {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly socketUrl: string;
  readonly httpAuthorization: PreparedHttpAuthorization | null;
  readonly target: RuntimeConnectionTarget;
  /** What the server said about itself while this connection was prepared. */
  readonly descriptor?: ExecutionEnvironmentDescriptor;
}

export type SupervisorConnectionPhase =
  | "available"
  | "offline"
  | "connecting"
  | "backoff"
  | "connected"
  | "blocked";

export type ConnectionAttemptStage = "preparing" | "opening" | "synchronizing";

export interface SupervisorConnectionState {
  readonly desired: boolean;
  readonly network: NetworkStatus;
  readonly phase: SupervisorConnectionPhase;
  readonly stage: ConnectionAttemptStage | null;
  readonly attempt: number;
  readonly generation: number;
  readonly lastFailure: ConnectionAttemptError | null;
  readonly retryAt: number | null;
  /** While connected: saved routes whose host refused this device's credential on the way. */
  readonly refusedRouteIds: ReadonlyArray<string>;
}

export const NO_REFUSED_ROUTES: ReadonlyArray<string> = Object.freeze([]);

export type ConnectionProjectionPhase = "disconnected" | "synchronizing" | "ready";

export function connectionProjectionPhase(
  state: SupervisorConnectionState,
): ConnectionProjectionPhase {
  switch (state.phase) {
    case "connecting":
      return "synchronizing";
    case "connected":
      return "ready";
    case "available":
    case "offline":
    case "backoff":
    case "blocked":
      return "disconnected";
  }
}

export const AVAILABLE_CONNECTION_STATE: SupervisorConnectionState = Object.freeze({
  desired: false,
  network: "unknown",
  phase: "available",
  stage: null,
  attempt: 0,
  generation: 0,
  lastFailure: null,
  retryAt: null,
  refusedRouteIds: NO_REFUSED_ROUTES,
});
