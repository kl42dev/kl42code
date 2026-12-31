import {
  isTeamHostFullAccess,
  type AuthClientPresentationMetadata,
  type AuthEnvironmentScope,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import {
  TEAM_HOST_ACCESS_VERSION,
  TEAM_HOST_LEASE_SECONDS,
  TEAM_HOST_LINK_APPROVAL_VERSION,
  TeamHostHttpsOrigin,
  teamHostProfileForPermissions,
} from "@t3tools/contracts/teamHostAccess";
import { parseUrl } from "@t3tools/shared/url";
import { msg } from "gt-i18n";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, type HttpMethod } from "effect/http";
import { resolveRemoteDpopWebSocketConnectionUrl } from "../authorization/remote.ts";
import { translatableDetail } from "../errors/translatable.ts";
import type { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import { orchestrationProtocolCompatibilityError } from "./compatibility.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS,
  dpopRenewalDelay,
  type ConnectionAttemptError,
  type LiveTeamHostConnectionTarget,
  type PreparedConnection,
  type TeamHostConnectionTarget,
  type TeamHostHttpAuthorization,
} from "./model.ts";
import { TeamHostPlatform, withTeamHostHttp } from "./teamHostPlatform.ts";
import { mapTeamHostError, type TeamHostProtocol } from "./teamHostProtocol.ts";

const DESCRIPTOR_TIMEOUT_MS = 2_500;
const DESCRIPTOR_MAX_AGE_NANOS = 5_000_000_000n;
const RENEWAL_RETRY_MS = 5_000;
const MAX_LEASE_MS = TEAM_HOST_LEASE_SECONDS * 1_000;

export const isCanonicalTeamHostOrigin = Schema.is(TeamHostHttpsOrigin);

/** The way out of every state without an account, so it is also what the row shows. */
export const signInToConnect = () =>
  new ConnectionBlockedError({
    reason: "authentication",
    ...translatableDetail(msg("Sign in to Connect to use this environment.")),
    hop: "device",
  });

/** The relay cannot renew the lease now. Nothing is lost, and the supervisor keeps retrying. */
export const waitingForConnect = () =>
  new ConnectionTransientError({
    reason: "connect-pending",
    ...translatableDetail(msg("Waiting for Connect. It reconnects by itself.")),
    hop: "relay",
  });

export const teamAccessEnded = (
  error?: Pick<ConnectionBlockedError, "hop" | "via" | "httpStatus">,
) =>
  new ConnectionBlockedError({
    hop: "relay",
    ...error,
    reason: "permission",
    ...translatableDetail(msg("This environment is no longer shared with you.")),
  });

const isRejectedSession = (error: ConnectionBlockedError) =>
  error.hop === "relay" &&
  error.reason === "authentication" &&
  error.failureCause !== "proof_invalid";

/** The relay or the host said that this account has no access now, whatever was cached before. */
export const isTeamAccessRefusal = (
  error: ConnectionAttemptError,
): error is ConnectionBlockedError =>
  error._tag === "ConnectionBlockedError" &&
  error.failureCause !== "proof_invalid" &&
  (error.reason === "permission" ||
    (error.hop === "relay" && error.httpStatus === 404) ||
    (error.hop === "server" && error.reason === "authentication"));

const endedLease = () =>
  new ConnectionTransientError({
    reason: "session-pending",
    detail: "The team session is being replaced.",
    hop: "server",
    via: "direct",
  });

const invalidHost = (detail: string) =>
  new ConnectionBlockedError({ reason: "configuration", detail, hop: "server", via: "direct" });

const descriptorFailure = (error: ConnectionAttemptError) =>
  error._tag === "ConnectionBlockedError"
    ? new ConnectionBlockedError({ ...error, tryAlternateRoute: true })
    : error;

interface Lease {
  readonly profile: TeamHostConnectionTarget["profile"];
  token: Redacted.Redacted<string>;
  readonly permissions: ReadonlyArray<AuthEnvironmentScope>;
  readonly thumbprint: string;
  expiresAt: number;
  monotonicExpiry: bigint;
  readonly replaced: Deferred.Deferred<never, ConnectionAttemptError>;
}

const remainingMs = Effect.fnUntraced(function* (lease: Lease) {
  // A backwards wall-clock adjustment cannot extend a credential.
  return Math.min(
    lease.expiresAt - (yield* Clock.currentTimeMillis),
    Number(lease.monotonicExpiry - (yield* Clock.monotonicTimeNanos)) / 1_000_000,
  );
});

interface RouteOptions {
  readonly scope: Scope.Scope;
  readonly issuance: {
    readonly lock: Semaphore.Semaphore;
    origin?: string;
  };
  readonly target: TeamHostConnectionTarget;
  readonly platform: typeof TeamHostPlatform.Service;
  readonly signer: ManagedRelayDpopSigner["Service"];
  readonly metadata: AuthClientPresentationMetadata;
  readonly protocol: TeamHostProtocol["Service"];
  readonly check: Effect.Effect<void, ConnectionBlockedError>;
  readonly closed: Effect.Effect<never, ConnectionBlockedError>;
  readonly readBearer: Effect.Effect<string, ConnectionBlockedError>;
  readonly rejectBearer: (bearer: string) => Effect.Effect<void>;
  readonly deny: TeamHostHttpAuthorization["deny"];
}

export const makeTeamHostRoute = Effect.fn("TeamHostAuthorization.makeRoute")(function* (
  options: RouteOptions,
) {
  const http = yield* HttpClient.HttpClient;
  const lock = yield* Semaphore.make(1);
  const { origin } = options.target;
  const issuedLeases = new Set<Lease>();
  let current: Lease | undefined;
  let retryAt = 0n;
  let pending:
    | {
        readonly thumbprint: string;
        readonly result: Deferred.Deferred<Lease, ConnectionAttemptError>;
      }
    | undefined;
  let checked:
    | {
        readonly at: bigint;
        readonly result: Result.Result<ExecutionEnvironmentDescriptor, ConnectionAttemptError>;
      }
    | undefined;
  const retire = (lease: Lease, error: ConnectionAttemptError = endedLease()) =>
    Effect.sync(() => {
      if (current === lease) current = undefined;
      issuedLeases.delete(lease);
    }).pipe(Effect.andThen(Deferred.fail(lease.replaced, error)), Effect.asVoid);
  const retireAll = (error?: ConnectionAttemptError) =>
    Effect.forEach(issuedLeases, (lease) => retire(lease, error), { discard: true });
  /** A refusal ends the leases it was about to renew, so a retry has to ask again. */
  const deny = (error: ConnectionBlockedError) =>
    retireAll(error).pipe(Effect.andThen(options.deny(error)));
  yield* Scope.addFinalizer(
    options.scope,
    Effect.sync(() => {
      current = undefined;
      pending = undefined;
      checked = undefined;
      issuedLeases.clear();
    }),
  );

  const blockOnDenial = <A>(operation: Effect.Effect<A, ConnectionAttemptError>) =>
    operation.pipe(
      Effect.mapError((error) =>
        isTeamAccessRefusal(error) && error.i18nMessage === undefined
          ? teamAccessEnded(error)
          : error,
      ),
      Effect.tapError((error) =>
        error._tag === "ConnectionBlockedError" && !error.tryAlternateRoute
          ? deny(error)
          : Effect.void,
      ),
    );

  const readDescriptor = Effect.fn("TeamHostAuthorization.descriptor")(function* () {
    yield* options.check;
    if (!isCanonicalTeamHostOrigin(origin))
      return yield* invalidHost("The team host origin is not approved.");
    const descriptor = yield* options.protocol.descriptor(origin).pipe(
      Effect.mapError(descriptorFailure),
      Effect.timeoutOrElse({
        duration: DESCRIPTOR_TIMEOUT_MS,
        orElse: () =>
          Effect.fail(
            new ConnectionTransientError({
              reason: "endpoint-unavailable",
              detail: "The approved team host did not answer.",
              hop: "server",
              via: "direct",
            }),
          ),
      }),
    );
    yield* options.check;
    if (descriptor.environmentId !== options.target.environmentId)
      return yield* descriptorFailure(
        invalidHost("The approved origin answered for a different environment."),
      );
    if (
      descriptor.capabilities.teamHostAccess !== TEAM_HOST_ACCESS_VERSION &&
      descriptor.capabilities.teamHostFullAccess !== TEAM_HOST_ACCESS_VERSION
    )
      return yield* new ConnectionBlockedError({
        reason: "unsupported",
        detail: "The host does not advertise team access.",
        hop: "server",
        via: "direct",
      });
    if (
      options.target.approvalId !== null &&
      descriptor.capabilities.teamHostLinkApproval !== TEAM_HOST_LINK_APPROVAL_VERSION
    )
      return yield* new ConnectionBlockedError({
        reason: "unsupported",
        detail: "The host does not support additional team links.",
        hop: "server",
        via: "direct",
      });
    const compatibility = orchestrationProtocolCompatibilityError(descriptor);
    if (compatibility !== null) return yield* compatibility;
    return descriptor;
  });

  const probe = Effect.gen(function* () {
    const result = yield* readDescriptor().pipe(Effect.result);
    const at = yield* Clock.monotonicTimeNanos;
    if (Result.isFailure(result) && result.failure._tag === "ConnectionTransientError") {
      checked = undefined;
      return "silent" as const;
    }
    checked = { at, result };
    return "answered" as const;
  });

  const verify = Effect.gen(function* () {
    yield* options.check;
    const now = yield* Clock.monotonicTimeNanos;
    if (checked !== undefined && now - checked.at < DESCRIPTOR_MAX_AGE_NANOS)
      return yield* Effect.fromResult(checked.result);
    const descriptor = yield* readDescriptor();
    checked = { at: yield* Clock.monotonicTimeNanos, result: Result.succeed(descriptor) };
    return descriptor;
  });

  const proof = Effect.fn("TeamHostAuthorization.proof")(function* (
    method: HttpMethod.HttpMethod,
    url: string,
    accessToken?: string,
  ) {
    yield* options.check;
    const signed = yield* options.signer
      .createProof({
        method,
        url,
        ...(accessToken === undefined ? {} : { accessToken }),
      })
      .pipe(
        Effect.mapError(
          () =>
            new ConnectionBlockedError({
              reason: "configuration",
              detail: "Could not sign the team connection request.",
              hop: "device",
            }),
        ),
      );
    yield* options.check;
    return signed;
  });

  const issue = Effect.fn("TeamHostAuthorization.issue")(function* (thumbprint: string) {
    const descriptor = yield* verify;
    const bearer = yield* options.readBearer;
    const assertion = yield* options.protocol
      .issue({
        issuer: options.target.relayOrigin,
        bearer,
        enrollmentId: options.target.enrollmentId,
        environmentId: options.target.environmentId,
        teamId: options.target.teamId,
        onUnauthorized: options.rejectBearer(bearer),
        createProof: (url) => proof("POST", url, bearer),
      })
      .pipe(
        Effect.catchTags({
          ConnectionTransientError: () => Effect.fail(waitingForConnect()),
          ConnectionBlockedError: (error) =>
            Effect.fail(isRejectedSession(error) ? signInToConnect() : error),
        }),
      );
    const exchangeProof = yield* proof("POST", `${origin}/oauth/token`);
    const startedAt = yield* Clock.currentTimeMillis;
    const startedMonotonic = yield* Clock.monotonicTimeNanos;
    const token = yield* options.protocol.exchange({
      origin,
      assertion: assertion.assertion,
      proof: exchangeProof,
    });
    yield* options.check;
    const profile = isTeamHostFullAccess(token.permissions)
      ? "full-access"
      : teamHostProfileForPermissions(token.permissions);
    if (
      profile === undefined ||
      (descriptor.capabilities.teamHostFullAccess === TEAM_HOST_ACCESS_VERSION) !==
        (profile === "full-access") ||
      !Number.isInteger(token.expiresInSeconds) ||
      token.expiresInSeconds < 0 ||
      !Number.isFinite(token.expiresAtEpochMs) ||
      !Number.isFinite(assertion.leaseExpiresAtEpochMs)
    )
      return yield* invalidHost("The team host returned an invalid lease.");
    const expiresAt = Math.min(
      startedAt + MAX_LEASE_MS,
      startedAt + token.expiresInSeconds * 1_000,
      token.expiresAtEpochMs,
      assertion.leaseExpiresAtEpochMs,
    );
    const lease: Lease = {
      profile,
      token: token.token,
      permissions: Object.freeze(token.permissions),
      thumbprint,
      expiresAt,
      monotonicExpiry: startedMonotonic + BigInt(Math.floor(expiresAt - startedAt)) * 1_000_000n,
      replaced: yield* Deferred.make<never, ConnectionAttemptError>(),
    };
    if ((yield* remainingMs(lease)) <= 0) return yield* endedLease();
    // Returning to an earlier origin requires a new decision for the current grant.
    options.issuance.origin = origin;
    return lease;
  });

  const getLease = Effect.fn("TeamHostAuthorization.getLease")(function* () {
    yield* options.check;
    const thumbprint = yield* options.signer.thumbprint.pipe(
      Effect.mapError(
        () =>
          new ConnectionBlockedError({
            reason: "configuration",
            detail: "Could not load the installation key for team access.",
            hop: "device",
          }),
      ),
    );
    const selected = yield* lock.withPermit(
      Effect.gen(function* () {
        yield* options.check;
        const cached = current;
        if (cached !== undefined) {
          const remaining = yield* remainingMs(cached);
          if (
            cached.thumbprint !== thumbprint ||
            options.issuance.origin !== origin ||
            remaining <= 0
          )
            yield* retire(cached);
          else if (
            remaining > DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS ||
            (yield* Clock.monotonicTimeNanos) < retryAt
          )
            return { read: Effect.succeed(cached), fallback: undefined };
        }
        if (pending !== undefined) {
          if (pending.thumbprint !== thumbprint) {
            return {
              read: Effect.fail(
                new ConnectionBlockedError({
                  reason: "authentication",
                  detail: "The installation key changed during team authorization.",
                  hop: "device",
                }),
              ),
              fallback: undefined,
            };
          }
          return { read: Deferred.await(pending.result), fallback: current };
        }
        const request = yield* Deferred.make<Lease, ConnectionAttemptError>();
        pending = { thumbprint, result: request };
        yield* options.issuance.lock.withPermit(issue(thumbprint)).pipe(
          Effect.timeoutOrElse({
            duration: "25 seconds",
            orElse: () =>
              Effect.fail(
                new ConnectionTransientError({
                  reason: "timeout",
                  detail: "The team credential renewal did not complete.",
                }),
              ),
          }),
          Effect.onExit((exit) =>
            lock.withPermit(
              Effect.gen(function* () {
                if (pending?.result !== request) return;
                pending = undefined;
                if (Exit.isSuccess(exit)) {
                  if (!(yield* Effect.isSuccess(options.check))) {
                    yield* Deferred.fail(request, signInToConnect());
                    return;
                  }
                  retryAt = 0n;
                  // Only Full access hosts extend the session behind the existing socket.
                  if (
                    current &&
                    current.thumbprint === exit.value.thumbprint &&
                    current.profile === "full-access" &&
                    exit.value.profile === "full-access" &&
                    (yield* remainingMs(current)) > 0
                  ) {
                    current.token = exit.value.token;
                    current.expiresAt = exit.value.expiresAt;
                    current.monotonicExpiry = exit.value.monotonicExpiry;
                    yield* Deferred.succeed(request, current);
                    return;
                  }
                  current = exit.value;
                  for (const previous of issuedLeases) {
                    if (
                      previous.thumbprint !== exit.value.thumbprint ||
                      previous.profile !== exit.value.profile ||
                      (yield* remainingMs(previous)) <= 0
                    )
                      yield* retire(previous);
                  }
                  issuedLeases.add(exit.value);
                } else {
                  retryAt =
                    (yield* Clock.monotonicTimeNanos) + BigInt(RENEWAL_RETRY_MS) * 1_000_000n;
                }
                yield* Deferred.done(request, exit);
              }),
            ),
          ),
          Effect.forkIn(options.scope),
        );
        return { read: Deferred.await(request), fallback: current };
      }),
    );
    return yield* blockOnDenial(selected.read).pipe(
      Effect.catchTags({
        ConnectionTransientError: Effect.fn("TeamHostAuthorization.retryableRenewalFailure")(
          function* (error) {
            const lease = selected.fallback;
            if (
              lease !== undefined &&
              current === lease &&
              options.issuance.origin === origin &&
              (yield* remainingMs(lease)) > 0
            )
              return lease;
            return yield* error;
          },
        ),
      }),
      Effect.tap(() => options.check),
      Effect.raceFirst(options.closed),
    );
  });

  const renew = Effect.fnUntraced(function* (lease: Lease) {
    for (;;) {
      if (current !== lease) break;
      const remaining = yield* remainingMs(lease);
      if (remaining <= 0) break;
      yield* Effect.sleep(Math.min(remaining, dpopRenewalDelay(remaining)));
      if ((yield* remainingMs(lease)) <= 0) break;
      yield* getLease().pipe(
        Effect.catchTags({
          ConnectionTransientError: () => Effect.void,
          ConnectionBlockedError: (error) =>
            Effect.fail(error.tryAlternateRoute ? endedLease() : error),
        }),
      );
    }
  });

  const validLease = Effect.fnUntraced(function* (lease: Lease) {
    yield* options.check;
    if (
      options.issuance.origin !== origin ||
      Deferred.isDoneUnsafe(lease.replaced) ||
      (yield* remainingMs(lease)) <= 0
    )
      return yield* endedLease();
  });
  const failAtExpiry = Effect.fnUntraced(function* (lease: Lease) {
    let remaining = yield* remainingMs(lease);
    while (remaining > 0) {
      yield* Effect.sleep(remaining);
      remaining = yield* remainingMs(lease);
    }
    yield* retire(lease);
    return yield* endedLease();
  });

  const target: LiveTeamHostConnectionTarget = {
    ...options.target,
    probe,
    prepare: Effect.suspend(() => prepare),
    deny,
  };
  const prepare = blockOnDenial(
    Effect.gen(function* () {
      const descriptor = yield* verify;
      const lease = yield* getLease();
      const socketBase = new URL(origin);
      socketBase.protocol = "wss:";
      const socketUrl = yield* withTeamHostHttp(
        resolveRemoteDpopWebSocketConnectionUrl({
          httpBaseUrl: origin,
          wsBaseUrl: socketBase.toString(),
          accessToken: Redacted.value(lease.token),
          createProof: ({ method, url, accessToken }) =>
            proof(method, url, accessToken).pipe(Effect.tap(() => validLease(lease))),
          strictAudience: true,
          clientMetadata: options.metadata,
          connectionMethod: "direct",
        }),
      ).pipe(
        Effect.provideService(TeamHostPlatform, options.platform),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.mapError((error) =>
          error._tag === "ConnectionBlockedError" || error._tag === "ConnectionTransientError"
            ? error
            : mapTeamHostError(error),
        ),
        // The host dropped this lease early. Only a new one says whether the access is over.
        Effect.catchIf(isTeamAccessRefusal, () =>
          retire(lease).pipe(Effect.andThen(Effect.fail(endedLease()))),
        ),
      );
      yield* validLease(lease);
      const released = yield* Deferred.make<void>();
      const checkPrepared = Effect.suspend((): Effect.Effect<void, ConnectionAttemptError> =>
        Deferred.isDoneUnsafe(released) ? Effect.fail(endedLease()) : options.check,
      );
      const valid = checkPrepared.pipe(Effect.andThen(validLease(lease)));
      return {
        environmentId: target.environmentId,
        label: descriptor.label,
        httpBaseUrl: origin,
        socketUrl,
        descriptor,
        target: { ...target, profile: lease.profile },
        httpAuthorization: {
          _tag: "TeamHost",
          get expiresAtEpochMs() {
            return lease.expiresAt;
          },
          permissions: lease.permissions,
          valid,
          ended: Effect.raceAllFirst([
            options.closed,
            Deferred.await(lease.replaced),
            failAtExpiry(lease),
            renew(lease).pipe(Effect.andThen(Effect.never)),
          ]),
          release: Deferred.succeed(released, undefined).pipe(Effect.asVoid),
          deny,
          expire: retireAll(),
          request: Effect.fn("TeamHostAuthorization.request")(function* (method, url, send) {
            const endpoint = parseUrl(url);
            if (
              endpoint?.origin !== origin ||
              endpoint.username ||
              endpoint.password ||
              endpoint.hash
            )
              return yield* invalidHost("The request is outside the approved team origin.");
            yield* valid;
            const active = yield* getLease();
            yield* validLease(lease);
            const accessToken = Redacted.value(active.token);
            const dpop = yield* blockOnDenial(proof(method, url, accessToken));
            yield* valid;
            yield* validLease(active);
            const result = yield* send({ authorization: `DPoP ${accessToken}`, dpop }).pipe(
              Effect.provideService(TeamHostPlatform, options.platform),
              Effect.raceFirst(options.closed),
            );
            yield* checkPrepared;
            yield* validLease(active);
            return result;
          }),
        } satisfies TeamHostHttpAuthorization,
      } satisfies PreparedConnection;
    }).pipe(
      // After the host was away, the next attempt can be minutes off.
      Effect.retry({ times: 1, while: ({ reason }) => reason === "session-pending" }),
    ),
  ).pipe(Effect.raceFirst(options.closed));

  return target;
});
