import type { EnvironmentId } from "@t3tools/contracts";
import {
  TeamHostEnrollment,
  teamHostEnvironmentAudience,
  TeamHostOrigins,
  type TeamHostState,
} from "@t3tools/contracts/teamHostAccess";
import {
  type TeamHostCompleteEnrollmentRequest,
  type TeamHostEnrollmentRecord,
  type TeamHostGrant,
  type TeamHostPutGrantRequest,
  type TeamHostRelayProfile,
  type TeamHostStartEnrollmentResponse,
} from "@t3tools/contracts/teamHostRelay";
import type { WsConnectAdminUser } from "@t3tools/contracts/wsConnectAuth";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { AtomRegistry } from "effect/reactivity";

import { readTeamHostChallenge, readTeamHostRelayErrorCode } from "./teamHostAdminRelay.ts";
import {
  createTeamHostAdminScope,
  readTeamHostAdminSession,
  TeamHostAdminScopeError,
} from "./teamHostAdminScope.ts";
import { wsConnectAccountAtom } from "./wsConnectSession.ts";

export { teamHostAdminSessionAtom } from "./teamHostAdminScope.ts";
export { createTeamHostRelayAdmin } from "./teamHostAdminRelay.ts";
export {
  createTeamHostAdminEnvironmentAccess,
  createTeamHostTrustedAdmin,
} from "./teamHostAdminEnvironment.ts";

export type TeamHostAdminProfile = TeamHostRelayProfile;

interface ApprovedHost {
  readonly origins: ReadonlyArray<string>;
  readonly profile: TeamHostAdminProfile;
}

type RelayChallenge = TeamHostStartEnrollmentResponse & {
  readonly relayKeyThumbprint: string;
};

interface HostAcceptance {
  readonly enrollment: TeamHostEnrollment;
  readonly proof: Redacted.Redacted<string>;
  readonly hostKeyThumbprint: string;
}

type RelayHeaders = { readonly authorization: string };

export interface TeamHostRelayAdmin {
  readonly origin: string;
  readonly list: (headers: RelayHeaders) => Promise<{
    readonly teamId: string;
    readonly enrollments: ReadonlyArray<TeamHostEnrollmentRecord>;
  }>;
  readonly begin: (
    headers: RelayHeaders,
    environmentId: EnvironmentId,
    expectedRevision: number,
  ) => Promise<RelayChallenge>;
  readonly complete: (
    headers: RelayHeaders,
    enrollmentId: string,
    input: TeamHostCompleteEnrollmentRequest,
  ) => Promise<TeamHostEnrollmentRecord>;
  readonly disable: (
    headers: RelayHeaders,
    enrollmentId: string,
    expectedRevision: number,
  ) => Promise<TeamHostEnrollmentRecord>;
  readonly listGrants: (
    headers: RelayHeaders,
    enrollmentId: string,
  ) => Promise<ReadonlyArray<TeamHostGrant>>;
  readonly setGrant: (
    headers: RelayHeaders,
    enrollmentId: string,
    accountId: string,
    input: TeamHostPutGrantRequest,
  ) => Promise<TeamHostGrant>;
  readonly isUnauthorized: (error: unknown) => boolean;
}

export interface TeamHostTrustedAdmin {
  readonly isCurrent: () => boolean;
  readonly canApproveViewer: boolean;
  readonly canApproveOperator: boolean;
  readonly status: (assertCurrent: () => void) => Promise<TeamHostState>;
  readonly accept: (
    assertCurrent: () => void,
    challenge: RelayChallenge,
    approval: ApprovedHost,
    hostKeyThumbprint: string,
  ) => Promise<HostAcceptance>;
  readonly unlink: (assertCurrent: () => void, enrollmentId: string) => Promise<void>;
}

const TeamHostAdminErrorReason = Schema.Literals([
  "scopeChanged",
  "sessionExpired",
  "hostAdminRequired",
  "unsupportedHost",
  "invalidOrigins",
  "reviewMismatch",
  "staleVersion",
  "permissionDenied",
  "unavailable",
]);
export type TeamHostAdminErrorReason = typeof TeamHostAdminErrorReason.Type;

export class TeamHostAdminError extends Schema.TaggedError<TeamHostAdminError>()(
  "TeamHostAdminError",
  { reason: TeamHostAdminErrorReason },
) {}

interface EnrollmentReview extends ApprovedHost {
  readonly environmentId: EnvironmentId;
  readonly enrollmentId: string;
  readonly relayIssuer: string;
  readonly relayKeyThumbprint: string;
  readonly challengeExpiresAt: string;
  readonly hostKeyThumbprint: string;
  readonly hostAccepted: boolean;
}

interface TeamHostAdminState {
  readonly busy: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly enrollments: ReadonlyArray<TeamHostEnrollmentRecord> | null;
  readonly relayError: TeamHostAdminErrorReason | null;
  readonly host: TeamHostState | null;
  readonly hostError: TeamHostAdminErrorReason | null;
  readonly grants: ReadonlyArray<TeamHostGrant> | null;
  readonly grantError: TeamHostAdminErrorReason | null;
  readonly review: EnrollmentReview | null;
}

export type TeamHostAdminController = ReturnType<typeof createTeamHostAdminController>;

const isTeamHostAdminError = Schema.is(Schema.Union([TeamHostAdminError, TeamHostAdminScopeError]));
const sameHostEnrollment = Schema.toEquivalence(TeamHostEnrollment);

function describeError(error: unknown): TeamHostAdminErrorReason {
  if (isTeamHostAdminError(error)) return error.reason;
  switch (readTeamHostRelayErrorCode(error)) {
    case "team_host_auth_invalid":
      return "sessionExpired";
    case "team_host_admin_required":
    case "team_host_profile_forbidden":
      return "permissionDenied";
    case "team_host_conflict":
    case "team_host_not_found":
      return "staleVersion";
    case "team_host_enrollment_proof_invalid":
      return "reviewMismatch";
    default:
      return "unavailable";
  }
}

const decodeOrigins = Schema.decodeUnknownOption(TeamHostOrigins);

function parseTeamHostOrigins(input: string) {
  return Option.getOrNull(
    decodeOrigins(
      input
        .split(/\r?\n/u)
        .map((origin) => origin.trim())
        .filter(Boolean),
    ),
  );
}

export function createTeamHostAdminController(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly session: NonNullable<ReturnType<typeof readTeamHostAdminSession>>;
  readonly relay: TeamHostRelayAdmin;
  readonly host: (environmentId: EnvironmentId) => TeamHostTrustedAdmin | null;
}) {
  const { registry, session, relay } = input;
  const relayScope = createTeamHostAdminScope(registry, session);
  const listeners = new Set<() => void>();
  let teamId: string | null = null;
  let observedHost: ReturnType<typeof readHost> | null = null;
  let state: TeamHostAdminState = {
    busy: false,
    environmentId: null,
    enrollments: null,
    relayError: null,
    host: null,
    hostError: null,
    grants: null,
    grantError: null,
    review: null,
  };
  let review: {
    readonly host: TeamHostTrustedAdmin;
    readonly scope: ReturnType<typeof createTeamHostAdminScope>;
    readonly challenge: RelayChallenge;
    readonly approval: ApprovedHost;
    readonly hostKeyThumbprint: string;
    readonly acceptance?: HostAcceptance;
  } | null = null;

  const update = (patch: Partial<TeamHostAdminState>) => {
    if (readTeamHostAdminSession(registry) !== session) return;
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };

  const currentEnrollment = () =>
    state.enrollments?.find(({ environmentId }) => environmentId === state.environmentId);

  const expireReview = () => {
    review = null;
    update({ review: null });
  };

  const replaceEnrollment = (enrollment: TeamHostEnrollmentRecord) => {
    update({
      enrollments: [
        ...(state.enrollments ?? []).filter(
          (item) => item.environmentId !== enrollment.environmentId,
        ),
        enrollment,
      ],
    });
  };

  const readHost = (environmentId: EnvironmentId) => {
    const host = input.host(environmentId);
    if (!host) throw new TeamHostAdminError({ reason: "hostAdminRequired" });
    return { host, scope: createTeamHostAdminScope(registry, session, host.isCurrent) };
  };

  function observeHost(connection: ReturnType<typeof readHost>, hostState: TeamHostState) {
    observedHost = connection;
    update({ host: hostState });
  }

  async function loadHost(environmentId: EnvironmentId) {
    observedHost = null;
    update({ host: null, hostError: null });
    try {
      const { host, scope } = readHost(environmentId);
      const enrollment = await scope.run(() => host.status(scope.assertCurrent));
      observeHost({ host, scope }, enrollment);
    } catch (error) {
      update({ hostError: describeError(error) });
    }
  }

  async function loadGrants() {
    const enrollment = currentEnrollment();
    update({ grants: null, grantError: null });
    if (enrollment?.status !== "active") return;
    try {
      const grants = await relayScope.relay(
        (headers) => relay.listGrants(headers, enrollment.enrollmentId),
        relay.isUnauthorized,
      );
      update({ grants });
    } catch (error) {
      update({ grantError: describeError(error) });
    }
  }

  async function loadRelay() {
    update({ relayError: null });
    try {
      const result = await relayScope.relay(relay.list, relay.isUnauthorized);
      teamId = result.teamId;
      update({ enrollments: result.enrollments });
      const enrollment = currentEnrollment();
      if (
        review &&
        (enrollment?.enrollmentId !== review.challenge.enrollmentId ||
          enrollment.status === "disabled")
      ) {
        expireReview();
      }
      await loadGrants();
    } catch (error) {
      update({ enrollments: null, grants: null, relayError: describeError(error) });
    }
  }

  async function run(
    action: () => Promise<void>,
    errorKey: "relayError" | "hostError" | "grantError" = "relayError",
  ) {
    if (state.busy || readTeamHostAdminSession(registry) !== session) return;
    update({ busy: true, [errorKey]: null });
    try {
      await action();
    } catch (error) {
      const reason = describeError(error);
      if (reason === "reviewMismatch" || (reason === "scopeChanged" && !review?.acceptance))
        expireReview();
      if (reason === "staleVersion" || reason === "unavailable" || reason === "reviewMismatch") {
        if (errorKey === "hostError" && state.environmentId !== null)
          await loadHost(state.environmentId);
        else await loadRelay();
      }
      update({ [errorKey]: reason });
    } finally {
      update({ busy: false });
    }
  }

  function currentReview() {
    if (!review) throw new TeamHostAdminError({ reason: "scopeChanged" });
    review.scope.assertCurrent();
    return review;
  }

  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh: () =>
      run(async () => {
        if (review && !review.acceptance && !review.host.isCurrent()) expireReview();
        await Promise.all([
          loadRelay(),
          state.environmentId === null ? Promise.resolve() : loadHost(state.environmentId),
        ]);
      }),
    select: (environmentId: EnvironmentId) =>
      run(async () => {
        if (state.environmentId === environmentId) return;
        expireReview();
        update({ environmentId, host: null, grants: null });
        await Promise.all([loadHost(environmentId), loadGrants()]);
      }),
    cancelReview: () => {
      if (!state.busy) expireReview();
    },
    begin: (originInput: string, profile: TeamHostAdminProfile) =>
      run(async () => {
        const { environmentId, enrollments, host: hostState } = state;
        const existing = currentEnrollment();
        if (
          environmentId === null ||
          !enrollments ||
          !hostState ||
          hostState.enrollment ||
          existing?.status === "active" ||
          review
        )
          return;
        const origins = parseTeamHostOrigins(originInput);
        if (!origins) throw new TeamHostAdminError({ reason: "invalidOrigins" });
        const { host, scope } = readHost(environmentId);
        if (
          !host.canApproveViewer ||
          (profile === "trusted-operator" && !host.canApproveOperator)
        ) {
          throw new TeamHostAdminError({ reason: "permissionDenied" });
        }
        const current = await scope.run(() => host.status(scope.assertCurrent));
        observeHost({ host, scope }, current);
        if (current.enrollment) {
          throw new TeamHostAdminError({ reason: "staleVersion" });
        }
        const challenge = await scope.relay(
          (headers) => relay.begin(headers, environmentId, existing?.revision ?? 0),
          relay.isUnauthorized,
        );
        const claims = await scope.run(() =>
          Effect.runPromise(readTeamHostChallenge(challenge.challenge)),
        );
        if (
          challenge.environmentId !== environmentId ||
          challenge.relayIssuer !== relay.origin ||
          challenge.teamId !== teamId ||
          claims.teamId !== teamId ||
          claims.environmentId !== environmentId ||
          claims.enrollmentId !== challenge.enrollmentId ||
          claims.sub !== session.accountId ||
          claims.iss !== relay.origin ||
          claims.aud !== teamHostEnvironmentAudience(environmentId)
        ) {
          throw new TeamHostAdminError({ reason: "reviewMismatch" });
        }
        const approval = { origins, profile };
        const { hostKeyThumbprint } = current;
        review = { host, scope, challenge, approval, hostKeyThumbprint };
        replaceEnrollment({
          environmentId,
          enrollmentId: challenge.enrollmentId,
          revision: challenge.revision,
          challengeExpiresAt: challenge.challengeExpiresAt,
          status: "pending",
          enrollment: null,
        });
        update({
          review: {
            ...approval,
            environmentId,
            enrollmentId: challenge.enrollmentId,
            relayIssuer: challenge.relayIssuer,
            relayKeyThumbprint: challenge.relayKeyThumbprint,
            challengeExpiresAt: challenge.challengeExpiresAt,
            hostKeyThumbprint,
            hostAccepted: false,
          },
        });
      }),
    accept: () =>
      run(async () => {
        const pending = currentReview();
        const { host, scope, challenge, approval, hostKeyThumbprint } = pending;
        if (pending.acceptance) return;
        const acceptance = await scope.run(() =>
          host.accept(scope.assertCurrent, challenge, approval, hostKeyThumbprint),
        );
        const { enrollment } = acceptance;
        if (
          acceptance.hostKeyThumbprint !== hostKeyThumbprint ||
          enrollment.environmentId !== challenge.environmentId ||
          enrollment.enrollmentId !== challenge.enrollmentId ||
          enrollment.teamId !== challenge.teamId ||
          enrollment.relayIssuer !== challenge.relayIssuer ||
          enrollment.relaySigningPublicKey !== challenge.relaySigningPublicKey ||
          enrollment.profile !== approval.profile ||
          enrollment.origins.length !== approval.origins.length ||
          !enrollment.origins.every((origin, index) => origin === approval.origins[index])
        ) {
          throw new TeamHostAdminError({ reason: "reviewMismatch" });
        }
        observeHost({ host, scope }, { enrollment, hostKeyThumbprint });
        review = { ...pending, acceptance };
        update({
          review: state.review && {
            ...state.review,
            hostAccepted: true,
          },
        });
      }, "hostError"),
    complete: (confirmedHostKeyThumbprint: string) =>
      run(async () => {
        const pending = review;
        if (!pending?.acceptance) return;
        const { challenge, acceptance, approval, hostKeyThumbprint } = pending;
        const { host, scope } = pending.host.isCurrent()
          ? pending
          : readHost(challenge.environmentId);
        if (confirmedHostKeyThumbprint !== hostKeyThumbprint)
          throw new TeamHostAdminError({ reason: "reviewMismatch" });
        const current = await scope.run(() => host.status(scope.assertCurrent));
        observeHost({ host, scope }, current);
        if (
          current.hostKeyThumbprint !== hostKeyThumbprint ||
          !current.enrollment ||
          !sameHostEnrollment(acceptance.enrollment, current.enrollment)
        ) {
          expireReview();
          throw new TeamHostAdminError({ reason: "staleVersion" });
        }
        const enrollment = await scope.relay(
          (headers) =>
            relay.complete(headers, challenge.enrollmentId, {
              expectedRevision: challenge.revision,
              proof: acceptance.proof,
              reviewedHostKeyThumbprint: current.hostKeyThumbprint,
              reviewedOrigins: approval.origins,
              reviewedProfile: approval.profile,
            }),
          relay.isUnauthorized,
        );
        replaceEnrollment(enrollment);
        expireReview();
        await loadGrants();
      }),
    disable: (enrollmentId: string, revision: number) =>
      run(async () => {
        const enrollment = currentEnrollment();
        if (
          enrollment?.enrollmentId !== enrollmentId ||
          enrollment.revision !== revision ||
          enrollment.status === "disabled"
        )
          return;
        const disabled = await relayScope.relay(
          (headers) => relay.disable(headers, enrollment.enrollmentId, enrollment.revision),
          relay.isUnauthorized,
        );
        replaceEnrollment(disabled);
        expireReview();
        update({ grants: null, grantError: null });
      }),
    unlink: (enrollmentId: string) =>
      run(async () => {
        const enrollment = state.host?.enrollment;
        if (
          !observedHost ||
          enrollment?.enrollmentId !== enrollmentId ||
          state.environmentId !== enrollment.environmentId
        )
          return;
        const { host, scope } = observedHost;
        await scope.run(() => host.unlink(scope.assertCurrent, enrollment.enrollmentId));
        expireReview();
        if (state.host) observeHost({ host, scope }, { ...state.host, enrollment: null });
      }, "hostError"),
    setGrant: (
      enrollmentId: string,
      user: WsConnectAdminUser,
      expectedVersion: number,
      profile: TeamHostAdminProfile | null,
    ) =>
      run(async () => {
        const enrollment = currentEnrollment();
        const { grants } = state;
        if (
          enrollment?.status !== "active" ||
          enrollment.enrollmentId !== enrollmentId ||
          !enrollment.enrollment ||
          grants === null
        )
          return;
        const existing = grants.find(({ accountId }) => accountId === user.userId);
        if ((existing?.version ?? 0) !== expectedVersion) {
          throw new TeamHostAdminError({ reason: "staleVersion" });
        }
        if (profile === null && !existing?.enabled) return;
        if (
          profile !== null &&
          !registry
            .get(wsConnectAccountAtom)
            .users?.some(({ userId, enabled }) => userId === user.userId && enabled)
        )
          return;
        if (profile === "trusted-operator" && enrollment.enrollment.profile !== profile) return;
        const updated = await relayScope.relay(
          (headers) =>
            relay.setGrant(headers, enrollment.enrollmentId, user.userId, {
              expectedVersion,
              enabled: profile !== null,
              profile: profile ?? existing?.profile ?? "viewer",
            }),
          relay.isUnauthorized,
        );
        update({
          grants: [...grants.filter(({ accountId }) => accountId !== updated.accountId), updated],
        });
      }, "grantError"),
  };
}
