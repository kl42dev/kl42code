import { sha256 } from "@noble/hashes/sha2";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  TEAM_HOST_REDEMPTION_SECONDS,
  teamHostAllowsProfile,
  type TeamHostLinkApprovalProofClaims,
} from "@t3tools/contracts/teamHostAccess";
import {
  TEAM_HOST_RELAY_PATH,
  TEAM_HOST_RELAY_PERMISSIONS,
  type TeamHostAdminHostPage,
  type TeamHostAdminListQuery,
  type TeamHostAssertionResponse,
  type TeamHostCompleteEnrollmentRequest,
  type TeamHostCompleteLinkResponse,
  type TeamHostDetachLinkResponse,
  type TeamHostDisabledHost,
  type TeamHostEnrollmentRecord,
  type TeamHostGrant,
  type TeamHostGrantedHost,
  type TeamHostPutGrantRequest,
  type TeamHostPutScopedGrantRequest,
  TeamHostRelayErrorCode,
  type TeamHostRelayProfile,
  type TeamHostScopedDirectory,
  type TeamHostScopedGrant,
  type TeamHostStartEnrollmentRequest,
  type TeamHostStartEnrollmentResponse,
  type TeamHostStartLinkResponse,
  teamHostScopedAssertionPath,
} from "@t3tools/contracts/teamHostRelay";
import { DPOP_MAX_CLOCK_SKEW_SECONDS, verifyDpopProof } from "@t3tools/shared/dpop";
import { and, asc, eq, exists, gt, inArray, isNotNull, ne, sql, type SQL } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as DpopProofs from "../auth/DpopProofs.ts";
import * as RelayDb from "../db.ts";
import { wsConnectTeams } from "../persistence/wsConnectTeamSchema.ts";
import {
  wsTeamHostEnrollments as enrollments,
  wsTeamHostEnrollmentTeams as enrollmentTeams,
  wsTeamHostGrants as grants,
  wsTeamHostLinkChallenges as linkChallenges,
} from "../persistence/wsTeamHostSchema.ts";
import { type AuditEvent, appendAuditEvent } from "../selfHosted/AuditRecord.ts";
import {
  legacyTeam,
  lockActiveLegacyMembership,
  lockActiveMembership,
} from "../selfHosted/LegacyTeam.ts";
import { revokeTeamHostGrants } from "./revokeTeamHostGrants.ts";
import * as TeamHostAccounts from "./TeamHostAccounts.ts";
import {
  TEAM_HOST_CHALLENGE_SECONDS,
  TEAM_HOST_LEASE_SECONDS,
  teamHostAudience,
} from "./teamHostProtocol.ts";
import * as TeamHostSigning from "./TeamHostSigning.ts";

type DecisionCode = Exclude<TeamHostRelayErrorCode, "team_host_internal">;
type AdminAuthority = "installation" | "team";
class TeamHostDecisionError extends Schema.TaggedError<
  TeamHostDecisionError,
  { readonly brand: unique symbol }
>()("TeamHostDecisionError", { code: TeamHostRelayErrorCode }) {
  override get message() {
    return "WS Connect team host decision rejected.";
  }
}

const Operation = Schema.Literals([
  "authorize-body",
  "load-team",
  "list-hosts",
  "list-installation-hosts",
  "issue-assertion",
  "list-enrollments",
  "start-enrollment",
  "complete-enrollment",
  "disable-enrollment",
  "list-grants",
  "put-grant",
  "start-link",
  "complete-link",
  "detach-link",
]);
type Operation = typeof Operation.Type;
class TeamHostSystemError extends Schema.TaggedError<
  TeamHostSystemError,
  { readonly brand: unique symbol }
>()("TeamHostSystemError", {
  operation: Operation,
  cause: Schema.Defect(),
}) {
  override get message() {
    return "WS Connect team host operation failed.";
  }
}

type Failure = TeamHostDecisionError | TeamHostSystemError;
type Bearer = Redacted.Redacted<string>;
type EnrollmentRow = typeof enrollments.$inferSelect;
type ApprovedEnrollment = NonNullable<EnrollmentRow["enrollment"]>;
type GrantRow = typeof grants.$inferSelect;
type LinkChallengeRow = typeof linkChallenges.$inferSelect;
type LinkRow = typeof enrollmentTeams.$inferSelect;
type TeamScope = { readonly teamId: string };
type HostScope = TeamScope & { readonly enrollmentId: string };
type AssertionRequest = {
  readonly enrollmentId: string;
  readonly environmentId: EnvironmentId;
  readonly requestPath: string;
  readonly proof: string | undefined;
};
type AssertionProof = Pick<AssertionRequest, "requestPath" | "proof">;
type ScopedBodyTarget =
  | { readonly operation: "disableEnrollment" }
  | ({ readonly operation: "startEnrollment" } & TeamScope)
  | ({
      readonly operation: "completeEnrollment" | "startLink" | "completeLink";
    } & HostScope)
  | ({ readonly operation: "issueAssertion" } & HostScope & AssertionProof)
  | ({ readonly operation: "putGrant"; readonly accountId: string } & HostScope);

export class TeamHostAccess extends Context.Service<
  TeamHostAccess,
  {
    readonly authorizeBody: (
      bearer: Bearer,
      admin?: AdminAuthority,
    ) => Effect.Effect<void, Failure>;
    readonly authorizeScopedBody: (
      bearer: Bearer,
      target: ScopedBodyTarget,
    ) => Effect.Effect<void, Failure>;
    readonly listHosts: (bearer: Bearer) => Effect.Effect<
      {
        readonly teamId: string;
        readonly hosts: ReadonlyArray<TeamHostGrantedHost>;
      },
      Failure
    >;
    readonly issueAssertion: (
      bearer: Bearer,
      input: AssertionRequest,
    ) => Effect.Effect<TeamHostAssertionResponse, Failure>;
    readonly listEnrollments: (
      bearer: Bearer,
      selectedTeamId?: string,
    ) => Effect.Effect<
      {
        readonly teamId: string;
        readonly enrollments: ReadonlyArray<TeamHostEnrollmentRecord>;
      },
      Failure
    >;
    readonly startEnrollment: (
      bearer: Bearer,
      input: TeamHostStartEnrollmentRequest,
      selectedTeamId?: string,
    ) => Effect.Effect<TeamHostStartEnrollmentResponse, Failure>;
    readonly completeEnrollment: (
      bearer: Bearer,
      enrollmentId: string,
      input: TeamHostCompleteEnrollmentRequest,
      selectedTeamId?: string,
    ) => Effect.Effect<TeamHostEnrollmentRecord, Failure>;
    readonly disableEnrollment: (
      bearer: Bearer,
      enrollmentId: string,
      expectedRevision: number,
    ) => Effect.Effect<TeamHostEnrollmentRecord, Failure>;
    readonly listGrants: (
      bearer: Bearer,
      enrollmentId: string,
    ) => Effect.Effect<{ readonly grants: ReadonlyArray<TeamHostGrant> }, Failure>;
    readonly putGrant: (
      bearer: Bearer,
      enrollmentId: string,
      accountId: string,
      input: TeamHostPutGrantRequest,
    ) => Effect.Effect<TeamHostGrant, Failure>;
    readonly listScopedHosts: (
      bearer: Bearer,
      scope: TeamScope,
    ) => Effect.Effect<TeamHostScopedDirectory, Failure>;
    readonly startLink: (
      bearer: Bearer,
      scope: HostScope,
      profile: TeamHostRelayProfile,
    ) => Effect.Effect<TeamHostStartLinkResponse, Failure>;
    readonly completeLink: (
      bearer: Bearer,
      scope: HostScope,
      proof: Redacted.Redacted<string>,
    ) => Effect.Effect<TeamHostCompleteLinkResponse, Failure>;
    readonly detachLink: (
      bearer: Bearer,
      scope: HostScope,
    ) => Effect.Effect<TeamHostDetachLinkResponse, Failure>;
    readonly listScopedGrants: (
      bearer: Bearer,
      scope: HostScope,
    ) => Effect.Effect<
      {
        readonly approvalId: string | null;
        readonly grants: ReadonlyArray<TeamHostScopedGrant>;
      },
      Failure
    >;
    readonly putScopedGrant: (
      bearer: Bearer,
      scope: HostScope & { readonly accountId: string },
      input: TeamHostPutScopedGrantRequest,
    ) => Effect.Effect<TeamHostScopedGrant, Failure>;
    readonly issueScopedAssertion: (
      bearer: Bearer,
      input: TeamScope & AssertionRequest,
    ) => Effect.Effect<TeamHostAssertionResponse, Failure>;
    readonly listInstallationHosts: <R>(
      bearer: Bearer,
      query: Effect.Effect<TeamHostAdminListQuery, Schema.SchemaError, R>,
    ) => Effect.Effect<TeamHostAdminHostPage, Failure, R>;
    readonly disableInstallationEnrollment: (
      bearer: Bearer,
      enrollmentId: string,
      expectedRevision: number,
    ) => Effect.Effect<TeamHostDisabledHost, Failure>;
  }
>()("t3code-relay/team-hosts/TeamHostAccess") {}

const denied = (code: DecisionCode) => new TeamHostDecisionError({ code });
const isDecisionError = Schema.is(TeamHostDecisionError);

const persisted =
  (operation: Operation) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.mapError(effect, (cause) =>
      isDecisionError(cause) ? cause : new TeamHostSystemError({ operation, cause }),
    );

const expiresAtIso = (epochSeconds: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(epochSeconds * 1_000));
const digest = (value: string) => Base64Url.encode(sha256(new TextEncoder().encode(value)));

const toEnrollmentRecord = (row: EnrollmentRow): TeamHostEnrollmentRecord => ({
  environmentId: row.environmentId,
  enrollmentId: row.enrollmentId,
  revision: row.revision,
  status: row.status,
  challengeExpiresAt: expiresAtIso(row.challengeExpiresAt),
  enrollment: row.enrollment,
});

const toGrant = (row: GrantRow): TeamHostGrant => ({
  enrollmentId: row.enrollmentId,
  accountId: row.accountId,
  grantId: row.grantId,
  version: row.version,
  enabled: row.enabled,
  profile: row.profile,
  permissions: TEAM_HOST_RELAY_PERMISSIONS[row.profile],
});

const sameOrder = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((item, index) => item === right[index]);

const approvedScope = (enrollment: ApprovedEnrollment, link: LinkRow) => {
  if (link.teamId === enrollment.teamId) {
    return { approvalId: null, profile: enrollment.profile };
  }
  if (
    !link.approvalId ||
    !link.approvalProfile ||
    !teamHostAllowsProfile(enrollment.profile, link.approvalProfile)
  ) {
    return undefined;
  }
  return { approvalId: link.approvalId, profile: link.approvalProfile };
};

const matchesLinkChallenge = (
  proof: TeamHostLinkApprovalProofClaims,
  pending: LinkChallengeRow,
  enrollment: ApprovedEnrollment,
  teamName: string,
  relayKeyThumbprint: string,
) =>
  proof.sub === enrollment.environmentId &&
  proof.environmentId === enrollment.environmentId &&
  proof.enrollmentId === pending.enrollmentId &&
  proof.teamId === pending.teamId &&
  proof.teamName === pending.teamName &&
  proof.teamName === teamName &&
  proof.accountId === pending.initiatingAccountId &&
  proof.approvalId === pending.approvalId &&
  proof.jti === pending.approvalId &&
  proof.challengeId === pending.challengeId &&
  proof.relayKeyThumbprint === relayKeyThumbprint &&
  proof.iat === pending.issuedAt &&
  proof.exp === pending.expiresAt &&
  proof.profile === pending.profile &&
  teamHostAllowsProfile(enrollment.profile, pending.profile);

const decisionTime = Effect.fn("wsConnect.teamHosts.decisionTime")(function* (session: {
  readonly expiresAtEpochMs: number;
}) {
  const now = yield* Clock.currentTimeMillis;
  if (session.expiresAtEpochMs <= now) return yield* denied("team_host_auth_invalid");
  return Math.floor(now / 1_000);
});

const loadTeam = Effect.fn("wsConnect.teamHosts.loadTeam")(function* () {
  const db = yield* RelayDb.RelayDb;
  const [team] = yield* db
    .select({ teamId: wsConnectTeams.id })
    .from(wsConnectTeams)
    .where(legacyTeam)
    .pipe(persisted("load-team"));
  if (!team)
    return yield* new TeamHostSystemError({ operation: "load-team", cause: "missing team" });
  return team.teamId;
});

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const { withTransaction } = yield* RelayDb.RelayTransactions;
  const accounts = yield* TeamHostAccounts.TeamHostAccounts;
  const signing = yield* TeamHostSigning.TeamHostSigning;
  const proofs = yield* DpopProofs.DpopProofReplay;
  const random = yield* SecureRandom.SecureRandom;
  const teamId = yield* loadTeam();
  const anchorEnrollment = (anchorTeamId: string) =>
    and(
      eq(enrollments.anchorTeamId, anchorTeamId),
      exists(
        db
          .select({ enrollmentId: enrollmentTeams.enrollmentId })
          .from(enrollmentTeams)
          .where(
            and(
              eq(enrollmentTeams.enrollmentId, enrollments.enrollmentId),
              eq(enrollmentTeams.teamId, anchorTeamId),
            ),
          ),
      ),
    );
  const legacyEnrollment = anchorEnrollment(teamId);
  const grantKey = (enrollmentId: string, accountId: string, selectedTeamId = teamId) =>
    and(
      eq(grants.enrollmentId, enrollmentId),
      eq(grants.teamId, selectedTeamId),
      eq(grants.accountId, accountId),
    );
  const linkKey = ({ enrollmentId, teamId }: HostScope) =>
    and(eq(enrollmentTeams.enrollmentId, enrollmentId), eq(enrollmentTeams.teamId, teamId));
  const challengeKey = ({ enrollmentId, teamId }: HostScope) =>
    and(eq(linkChallenges.enrollmentId, enrollmentId), eq(linkChallenges.teamId, teamId));
  const findLegacyMembership = (userId: string) =>
    lockActiveLegacyMembership(db, userId).pipe(
      Effect.map((membership) => (membership?.teamId === teamId ? membership : undefined)),
    );

  const hasAdditionalTeamLinks = Effect.fn("wsConnect.teamHosts.hasAdditionalTeamLinks")(function* (
    enrollmentId: string,
    anchorTeamId = teamId,
  ) {
    const [otherLink] = yield* db
      .select({ teamId: enrollmentTeams.teamId })
      .from(enrollmentTeams)
      .where(
        and(
          eq(enrollmentTeams.enrollmentId, enrollmentId),
          ne(enrollmentTeams.teamId, anchorTeamId),
        ),
      )
      .limit(1);
    return otherLink !== undefined;
  });

  const accountSession = Effect.fn("wsConnect.teamHosts.accountSession")(function* (
    bearer: Bearer,
    subjectId?: string,
  ) {
    const session = yield* accounts.lockSession(bearer, subjectId);
    if (!session) return yield* denied("team_host_auth_invalid");
    yield* decisionTime(session);
    return session;
  });

  const authenticate = Effect.fn("wsConnect.teamHosts.authenticate")(function* (
    bearer: Bearer,
    admin?: AdminAuthority,
    subjectId?: string,
  ) {
    const session = yield* accountSession(bearer, subjectId);
    const membership = yield* findLegacyMembership(session.userId);
    if (
      (admin === "installation" && (session.role !== "admin" || !membership)) ||
      (admin === "team" && membership?.role !== "admin")
    ) {
      return yield* denied("team_host_admin_required");
    }
    return { ...session, member: membership !== undefined };
  });

  const scopedSession = Effect.fn("wsConnect.teamHosts.scopedSession")(function* (
    bearer: Bearer,
    selectedTeamId: string,
    admin?: AdminAuthority,
    subjectId?: string,
  ) {
    const session = yield* accountSession(bearer, subjectId);
    const membership = yield* lockActiveMembership(db, session.userId, selectedTeamId);
    if (!membership) return yield* denied("team_host_not_found");
    if (
      (admin === "installation" && session.role !== "admin") ||
      (admin === "team" && membership.role !== "admin")
    ) {
      return yield* denied("team_host_admin_required");
    }
    return { ...session, membership };
  });

  const installationSession = Effect.fn("wsConnect.teamHosts.installationSession")(function* (
    bearer: Bearer,
  ) {
    const session = yield* accountSession(bearer);
    if (session.role !== "admin") return yield* denied("team_host_admin_required");
    return session;
  });

  const anchorSession = Effect.fn("wsConnect.teamHosts.anchorSession")(function* (
    bearer: Bearer,
    selectedTeamId: string | undefined,
  ) {
    if (selectedTeamId === undefined) {
      const admin = yield* authenticate(bearer, "installation");
      return { ...admin, anchorTeamId: teamId };
    }
    const admin = yield* scopedSession(bearer, selectedTeamId, "installation");
    return { ...admin, anchorTeamId: admin.membership.teamId };
  });

  const authorizeBody = Effect.fn("wsConnect.teamHosts.authorizeBody")(
    function* (bearer: Bearer, admin?: AdminAuthority) {
      yield* authenticate(bearer, admin);
    },
    withTransaction,
    persisted("authorize-body"),
  );

  const hasCurrentSigningKey = (row: EnrollmentRow) =>
    row.relayIssuer === signing.issuer && row.relayKeyThumbprint === signing.thumbprint;

  const enrollmentById = Effect.fn("wsConnect.teamHosts.enrollmentById")(function* (
    enrollmentId: string,
    lock: "share" | "update",
    filter?: SQL,
  ) {
    const [row] = yield* db
      .select()
      .from(enrollments)
      .where(and(eq(enrollments.enrollmentId, enrollmentId), filter))
      .for(lock);
    return row;
  });

  const activeEnrollment = (row: EnrollmentRow | undefined) =>
    row?.current && row.status === "active" && hasCurrentSigningKey(row) ? row.enrollment : null;

  // Account, team and membership locks precede this enrollment lock. Link, challenge and grant
  // decisions share the enrollment lock; archive serializes using the exclusive team lock.
  const extraLinkEnrollment = Effect.fn("wsConnect.teamHosts.extraLinkEnrollment")(function* (
    scope: HostScope,
    lock: "share" | "update",
  ) {
    const row = yield* enrollmentById(scope.enrollmentId, lock);
    const enrollment = activeEnrollment(row);
    if (!enrollment) return yield* denied("team_host_not_found");
    if (enrollment.teamId === scope.teamId) return yield* denied("team_host_conflict");
    return enrollment;
  });

  const approvedLink = Effect.fn("wsConnect.teamHosts.approvedLink")(function* (
    scope: HostScope,
    lock: "share" | "update",
  ) {
    const row = yield* enrollmentById(scope.enrollmentId, lock);
    const enrollment = activeEnrollment(row);
    if (!enrollment) return undefined;
    const [link] = yield* db.select().from(enrollmentTeams).where(linkKey(scope));
    const approval = link && approvedScope(enrollment, link);
    return approval && { enrollment, ...approval };
  });

  const scopedGrantForSession = Effect.fn("wsConnect.teamHosts.scopedGrantForSession")(function* (
    scope: HostScope,
    userId: string,
  ) {
    const link = yield* approvedLink(scope, "share");
    if (!link) return yield* denied("team_host_grant_required");
    const [grant] = yield* db
      .select()
      .from(grants)
      .where(grantKey(scope.enrollmentId, userId, scope.teamId))
      .for("share");
    if (!grant?.enabled || !teamHostAllowsProfile(link.profile, grant.profile)) {
      return yield* denied("team_host_grant_required");
    }
    return { link, grant };
  });

  const actorChallenge = Effect.fn("wsConnect.teamHosts.actorChallenge")(function* (
    scope: HostScope,
    actor: { readonly userId: string; readonly expiresAtEpochMs: number },
  ) {
    const [pending] = yield* db.select().from(linkChallenges).where(challengeKey(scope));
    const now = yield* decisionTime(actor);
    if (!pending || pending.initiatingAccountId !== actor.userId || pending.expiresAt <= now) {
      return yield* denied("team_host_conflict");
    }
    return pending;
  });

  const requireGrantSubject = Effect.fn("wsConnect.teamHosts.requireGrantSubject")(function* (
    teamId: string,
    accountId: string,
    enabled: boolean | undefined,
  ) {
    if (enabled === undefined || !(yield* lockActiveMembership(db, accountId, teamId))) {
      return yield* denied("team_host_not_found");
    }
    return enabled;
  });

  const verifyAssertionProof = Effect.fn("wsConnect.teamHosts.verifyAssertionProof")(function* (
    bearer: Bearer,
    { requestPath, proof }: AssertionProof,
    expectedPath: string,
    session: { readonly expiresAtEpochMs: number },
  ) {
    if (requestPath !== expectedPath || !proof || proof.length > 4_096) {
      return yield* denied("team_host_proof_invalid");
    }
    const verified = verifyDpopProof({
      proof,
      method: "POST",
      url: `${signing.issuer}${expectedPath}`,
      expectedAccessToken: Redacted.value(bearer),
      nowEpochSeconds: yield* decisionTime(session),
    });
    if (!verified.ok) return yield* denied("team_host_proof_invalid");
    return verified;
  });

  const consumeAssertionProof = Effect.fn("wsConnect.teamHosts.consumeAssertionProof")(function* (
    verified: { readonly thumbprint: string; readonly jti: string; readonly iat: number },
    session: { readonly expiresAtEpochMs: number },
  ) {
    const consumed = yield* proofs.consume({
      thumbprint: verified.thumbprint,
      jti: `team-host:${digest(verified.jti)}`,
      iat: verified.iat,
      expiresAt: DateTime.makeUnsafe((verified.iat + DPOP_MAX_CLOCK_SKEW_SECONDS + 1) * 1_000),
    });
    if (!consumed) return yield* denied("team_host_proof_invalid");
    const iat = yield* decisionTime(session);
    if (Math.abs(iat - verified.iat) > DPOP_MAX_CLOCK_SKEW_SECONDS) {
      return yield* denied("team_host_proof_invalid");
    }
    return iat;
  });

  const authorizeScopedBody = Effect.fn("wsConnect.teamHosts.authorizeScopedBody")(
    function* (bearer: Bearer, target: ScopedBodyTarget) {
      if (target.operation === "disableEnrollment") {
        yield* installationSession(bearer);
        return;
      }
      if (target.operation === "issueAssertion") {
        const session = yield* scopedSession(bearer, target.teamId);
        yield* scopedGrantForSession(
          { ...target, teamId: session.membership.teamId },
          session.userId,
        );
        yield* verifyAssertionProof(
          bearer,
          target,
          teamHostScopedAssertionPath(session.membership.teamId, target.enrollmentId),
          session,
        );
        return;
      }
      if (target.operation === "startEnrollment" || target.operation === "completeEnrollment") {
        const session = yield* scopedSession(bearer, target.teamId, "installation");
        if (target.operation === "completeEnrollment") {
          const row = yield* enrollmentById(
            target.enrollmentId,
            "share",
            anchorEnrollment(session.membership.teamId),
          );
          if (!row) return yield* denied("team_host_not_found");
        }
        return;
      }
      const actor = yield* scopedSession(
        bearer,
        target.teamId,
        "team",
        target.operation === "putGrant" ? target.accountId : undefined,
      );
      const scope = { ...target, teamId: actor.membership.teamId };
      if (target.operation === "putGrant") {
        yield* requireGrantSubject(scope.teamId, target.accountId, actor.subjectEnabled);
        if (!(yield* approvedLink(scope, "share"))) return yield* denied("team_host_not_found");
        return;
      }
      yield* extraLinkEnrollment(scope, "share");
      if (target.operation === "completeLink") yield* actorChallenge(scope, actor);
    },
    withTransaction,
    persisted("authorize-body"),
  );

  const listHosts = Effect.fn("wsConnect.teamHosts.listHosts")(
    function* (bearer: Bearer) {
      const session = yield* authenticate(bearer);
      if (!session.member) return { teamId, hosts: [] };
      const rows = yield* db
        .select({
          environmentId: enrollments.environmentId,
          enrollment: enrollments.enrollment,
          grant: grants,
        })
        .from(grants)
        .innerJoin(enrollments, eq(enrollments.enrollmentId, grants.enrollmentId))
        .where(
          and(
            legacyEnrollment,
            eq(grants.teamId, teamId),
            eq(grants.accountId, session.userId),
            eq(grants.enabled, true),
            eq(enrollments.current, true),
            eq(enrollments.status, "active"),
            eq(enrollments.relayIssuer, signing.issuer),
            eq(enrollments.relayKeyThumbprint, signing.thumbprint),
          ),
        )
        .orderBy(asc(enrollments.environmentId));
      yield* decisionTime(session);
      return {
        teamId,
        hosts: rows.flatMap(
          ({ environmentId, enrollment, grant }): ReadonlyArray<TeamHostGrantedHost> =>
            enrollment
              ? [
                  {
                    environmentId,
                    enrollmentId: grant.enrollmentId,
                    origins: enrollment.origins,
                    grantId: grant.grantId,
                    grantVersion: grant.version,
                    profile: grant.profile,
                    permissions: TEAM_HOST_RELAY_PERMISSIONS[grant.profile],
                  },
                ]
              : [],
        ),
      };
    },
    withTransaction,
    persisted("list-hosts"),
  );

  const recordAssertion = Effect.fn("wsConnect.teamHosts.recordAssertion")(
    (
      actor: NonNullable<AuditEvent["actor"]>,
      grant: typeof grants.$inferSelect,
      approvalId: string | null = null,
    ) =>
      appendAuditEvent(db, {
        actor,
        teamId: grant.teamId,
        action: "host.assertion_issue",
        targetType: "host_grant",
        targetId: grant.grantId,
        details: {
          enrollmentId: grant.enrollmentId,
          after: {
            profile: grant.profile,
            version: grant.version,
            ...(approvalId !== null && { approvalId }),
          },
        },
      }),
  );

  const issueAssertion = Effect.fn("wsConnect.teamHosts.issueAssertion")(
    function* (
      bearer: Bearer,
      {
        enrollmentId,
        environmentId,
        requestPath,
        proof,
      }: Parameters<TeamHostAccess["Service"]["issueAssertion"]>[1],
    ) {
      const session = yield* authenticate(bearer);
      const expectedPath = `${TEAM_HOST_RELAY_PATH}/${enrollmentId}/assertions`;
      const verified = yield* verifyAssertionProof(
        bearer,
        { requestPath, proof },
        expectedPath,
        session,
      );

      const row = yield* enrollmentById(enrollmentId, "share", legacyEnrollment);
      const enrollment =
        row?.current &&
        row.status === "active" &&
        row.environmentId === environmentId &&
        hasCurrentSigningKey(row)
          ? row.enrollment
          : null;
      const [grant] =
        enrollment && session.member
          ? yield* db
              .select()
              .from(grants)
              .where(grantKey(enrollmentId, session.userId))
              .for("share")
          : [];

      const iat = yield* consumeAssertionProof(verified, session);
      if (
        !grant?.enabled ||
        (grant.profile === "trusted-operator" && enrollment?.profile !== grant.profile)
      ) {
        return null;
      }
      const exp = iat + TEAM_HOST_LEASE_SECONDS;
      const assertion = yield* signing.signAssertion({
        iss: signing.issuer,
        aud: teamHostAudience(environmentId),
        sub: session.userId,
        jti: yield* random.uuidV4(),
        iat,
        exp,
        teamId,
        environmentId,
        enrollmentId,
        grantId: grant.grantId,
        grantVersion: grant.version,
        profile: grant.profile,
        permissions: TEAM_HOST_RELAY_PERMISSIONS[grant.profile],
        cnf: { jkt: verified.thumbprint },
      });
      yield* recordAssertion(session, grant);
      return { assertion, leaseExpiresAt: expiresAtIso(exp) };
    },
    withTransaction,
    // Commit the DPoP replay marker even when the active session has no grant.
    Effect.filterOrElse(
      (issued) => issued !== null,
      () => denied("team_host_grant_required"),
    ),
    persisted("issue-assertion"),
  );

  const listEnrollments = Effect.fn("wsConnect.teamHosts.listEnrollments")(
    function* (bearer: Bearer, selectedTeamId?: string) {
      const admin = yield* anchorSession(bearer, selectedTeamId);
      const filter =
        selectedTeamId === undefined
          ? legacyEnrollment
          : eq(enrollments.anchorTeamId, admin.anchorTeamId);
      const rows = yield* db
        .select()
        .from(enrollments)
        .where(and(filter, eq(enrollments.current, true)))
        .orderBy(asc(enrollments.environmentId));
      yield* decisionTime(admin);
      return { teamId: admin.anchorTeamId, enrollments: rows.map(toEnrollmentRecord) };
    },
    withTransaction,
    persisted("list-enrollments"),
  );

  const startEnrollment = Effect.fn("wsConnect.teamHosts.startEnrollment")(
    function* (
      bearer: Bearer,
      { environmentId, expectedRevision }: TeamHostStartEnrollmentRequest,
      selectedTeamId?: string,
    ) {
      const admin = yield* anchorSession(bearer, selectedTeamId);
      const teamId = admin.anchorTeamId;
      const filter =
        selectedTeamId === undefined ? legacyEnrollment : eq(enrollments.anchorTeamId, teamId);
      const [current] = yield* db
        .select()
        .from(enrollments)
        .where(
          and(filter, eq(enrollments.environmentId, environmentId), eq(enrollments.current, true)),
        )
        .for("update");
      if ((current?.revision ?? 0) !== expectedRevision || current?.status === "active") {
        return yield* denied("team_host_conflict");
      }
      if (current) {
        if (yield* hasAdditionalTeamLinks(current.enrollmentId, teamId)) {
          return yield* denied("team_host_conflict");
        }
        yield* db
          .update(enrollments)
          .set({ current: false, status: "disabled" })
          .where(eq(enrollments.enrollmentId, current.enrollmentId));
      }

      const enrollmentId = yield* random.uuidV4();
      const challengeId = yield* random.uuidV4();
      const revision = expectedRevision + 1;
      const iat = yield* decisionTime(admin);
      const exp = iat + TEAM_HOST_CHALLENGE_SECONDS;
      const created = yield* db
        .insert(enrollments)
        .values({
          enrollmentId,
          environmentId,
          anchorTeamId: teamId,
          revision,
          current: true,
          status: "pending",
          initiatingAccountId: admin.userId,
          challengeId,
          challengeIssuedAt: iat,
          challengeExpiresAt: exp,
          relayIssuer: signing.issuer,
          relayKeyThumbprint: signing.thumbprint,
        })
        .onConflictDoNothing()
        .returning({ enrollmentId: enrollments.enrollmentId });
      if (created.length === 0) return yield* denied("team_host_conflict");
      yield* db.insert(enrollmentTeams).values({ enrollmentId, teamId });

      const challenge = yield* signing.signChallenge({
        iss: signing.issuer,
        aud: teamHostAudience(environmentId),
        sub: admin.userId,
        jti: challengeId,
        iat,
        exp,
        teamId,
        environmentId,
        enrollmentId,
      });
      yield* appendAuditEvent(db, {
        actor: admin,
        teamId,
        action: "host.start",
        targetType: "host_enrollment",
        targetId: enrollmentId,
        details: {
          environmentId,
          before: current ? { revision: current.revision, status: current.status } : null,
          after: { revision, status: "pending" },
        },
      });
      return {
        teamId,
        environmentId,
        enrollmentId,
        revision,
        challenge,
        challengeExpiresAt: expiresAtIso(exp),
        relayIssuer: signing.issuer,
        relaySigningPublicKey: signing.publicKey,
      };
    },
    withTransaction,
    persisted("start-enrollment"),
  );

  const completeEnrollment = Effect.fn("wsConnect.teamHosts.completeEnrollment")(
    function* (
      bearer: Bearer,
      enrollmentId: string,
      input: TeamHostCompleteEnrollmentRequest,
      selectedTeamId?: string,
    ) {
      const admin = yield* anchorSession(bearer, selectedTeamId);
      const teamId = admin.anchorTeamId;
      const row = yield* enrollmentById(enrollmentId, "update", anchorEnrollment(teamId));
      if (!row) return yield* denied("team_host_not_found");
      if (
        !row.current ||
        row.status === "disabled" ||
        row.initiatingAccountId !== admin.userId ||
        !hasCurrentSigningKey(row)
      ) {
        return yield* denied("team_host_conflict");
      }
      const acceptanceDigest = digest(Redacted.value(input.proof));
      if (row.status === "active") {
        const enrollment = row.enrollment;
        yield* decisionTime(admin);
        if (
          enrollment &&
          row.revision === input.expectedRevision + 1 &&
          row.acceptanceDigest === acceptanceDigest &&
          enrollment.hostKeyThumbprint === input.reviewedHostKeyThumbprint &&
          enrollment.profile === input.reviewedProfile &&
          sameOrder(enrollment.origins, input.reviewedOrigins)
        ) {
          return toEnrollmentRecord(row);
        }
        return yield* denied("team_host_conflict");
      }
      if (
        row.revision !== input.expectedRevision ||
        row.challengeExpiresAt <= (yield* decisionTime(admin))
      ) {
        return yield* denied("team_host_conflict");
      }

      const proof = yield* signing
        .verifyAcceptance({ proof: input.proof, environmentId: row.environmentId })
        .pipe(Effect.mapError(() => denied("team_host_enrollment_proof_invalid")));
      if (
        proof.sub !== row.environmentId ||
        proof.environmentId !== row.environmentId ||
        proof.teamId !== row.anchorTeamId ||
        proof.enrollmentId !== enrollmentId ||
        proof.jti !== enrollmentId ||
        proof.accountId !== admin.userId ||
        proof.challengeId !== row.challengeId ||
        proof.relayKeyThumbprint !== row.relayKeyThumbprint ||
        proof.iat !== row.challengeIssuedAt ||
        proof.exp !== row.challengeExpiresAt ||
        proof.hostKeyThumbprint !== input.reviewedHostKeyThumbprint ||
        proof.profile !== input.reviewedProfile ||
        !sameOrder(proof.origins, input.reviewedOrigins) ||
        !sameOrder(proof.permissions, TEAM_HOST_RELAY_PERMISSIONS[proof.profile])
      ) {
        return yield* denied("team_host_enrollment_proof_invalid");
      }
      if (row.challengeExpiresAt <= (yield* decisionTime(admin)))
        return yield* denied("team_host_conflict");

      const accepted = {
        status: "active" as const,
        revision: row.revision + 1,
        acceptanceDigest,
        enrollment: {
          teamId: row.anchorTeamId,
          environmentId: row.environmentId,
          enrollmentId,
          relayIssuer: signing.issuer,
          relaySigningPublicKey: signing.publicKey,
          hostKeyThumbprint: proof.hostKeyThumbprint,
          environmentPublicKey: proof.environmentPublicKey,
          origins: proof.origins,
          profile: proof.profile,
          permissions: proof.permissions,
        },
      };
      yield* db.update(enrollments).set(accepted).where(eq(enrollments.enrollmentId, enrollmentId));
      yield* appendAuditEvent(db, {
        actor: admin,
        teamId,
        action: "host.complete",
        targetType: "host_enrollment",
        targetId: enrollmentId,
        details: {
          before: { revision: row.revision, status: row.status },
          after: { revision: accepted.revision, status: accepted.status },
        },
      });
      return toEnrollmentRecord({ ...row, ...accepted });
    },
    withTransaction,
    persisted("complete-enrollment"),
  );

  const disableEnrollment = Effect.fn("wsConnect.teamHosts.disableEnrollment")(
    function* (bearer: Bearer, enrollmentId: string, expectedRevision: number) {
      const admin = yield* authenticate(bearer, "installation");
      const row = yield* enrollmentById(enrollmentId, "update", legacyEnrollment);
      if (!row) return yield* denied("team_host_not_found");
      if (!row.current || row.status === "disabled" || row.revision !== expectedRevision) {
        return yield* denied("team_host_conflict");
      }
      if (yield* hasAdditionalTeamLinks(enrollmentId)) return yield* denied("team_host_conflict");
      yield* decisionTime(admin);
      const disabled = { status: "disabled" as const, revision: row.revision + 1 };
      yield* db.update(enrollments).set(disabled).where(eq(enrollments.enrollmentId, enrollmentId));
      const challengesRevoked = (yield* db
        .delete(linkChallenges)
        .where(eq(linkChallenges.enrollmentId, enrollmentId))
        .returning({ enrollmentId: linkChallenges.enrollmentId })).length;
      yield* appendAuditEvent(db, {
        actor: admin,
        action: "host.disable",
        targetType: "host_enrollment",
        targetId: enrollmentId,
        details: {
          before: { revision: row.revision, status: row.status },
          after: disabled,
          ...(challengesRevoked > 0 && { challengesRevoked }),
        },
      });
      return toEnrollmentRecord({ ...row, ...disabled });
    },
    withTransaction,
    persisted("disable-enrollment"),
  );

  const listGrants = Effect.fn("wsConnect.teamHosts.listGrants")(
    function* (bearer: Bearer, enrollmentId: string) {
      const admin = yield* authenticate(bearer, "team");
      const row = yield* enrollmentById(enrollmentId, "share", legacyEnrollment);
      if (!row?.current) return yield* denied("team_host_not_found");
      const rows = yield* db
        .select()
        .from(grants)
        .where(and(eq(grants.enrollmentId, enrollmentId), eq(grants.teamId, teamId)))
        .orderBy(asc(grants.accountId));
      yield* decisionTime(admin);
      return { grants: rows.map(toGrant) };
    },
    withTransaction,
    persisted("list-grants"),
  );

  const putGrant = Effect.fn("wsConnect.teamHosts.putGrant")(
    function* (
      bearer: Bearer,
      enrollmentId: string,
      accountId: string,
      input: TeamHostPutGrantRequest,
    ) {
      const admin = yield* authenticate(bearer, "team", accountId);
      const accountEnabled = admin.subjectEnabled;
      if (accountEnabled === undefined) return yield* denied("team_host_not_found");
      if (input.enabled && (!accountEnabled || !(yield* findLegacyMembership(accountId)))) {
        return yield* denied("team_host_grant_required");
      }

      const row = yield* enrollmentById(enrollmentId, "update", legacyEnrollment);
      if (!row) return yield* denied("team_host_not_found");
      if (
        !row.current ||
        row.status !== "active" ||
        !row.enrollment ||
        !hasCurrentSigningKey(row)
      ) {
        return yield* denied("team_host_conflict");
      }
      return yield* saveGrant(
        admin,
        { enrollmentId, teamId },
        accountId,
        input,
        row.enrollment.profile,
      );
    },
    withTransaction,
    persisted("put-grant"),
  );

  const saveGrant = Effect.fn("wsConnect.teamHosts.saveGrant")(function* (
    admin: {
      readonly userId: string;
      readonly username: string;
      readonly expiresAtEpochMs: number;
    },
    { enrollmentId, teamId }: HostScope,
    accountId: string,
    input: TeamHostPutGrantRequest,
    ceiling: TeamHostRelayProfile,
  ) {
    const key = grantKey(enrollmentId, accountId, teamId);
    const [current] = yield* db.select().from(grants).where(key);
    if ((current?.version ?? 0) !== input.expectedVersion)
      return yield* denied("team_host_conflict");
    const profile = input.profile ?? current?.profile ?? "viewer";
    if (!teamHostAllowsProfile(ceiling, profile)) {
      return yield* denied("team_host_profile_forbidden");
    }
    yield* decisionTime(admin);

    const values = { enabled: input.enabled, profile, version: input.expectedVersion + 1 };
    const grantId = current?.grantId ?? (yield* random.uuidV4());
    const grant = { enrollmentId, teamId, accountId, grantId, ...values };
    if (current) yield* db.update(grants).set(values).where(key);
    else yield* db.insert(grants).values(grant);
    yield* appendAuditEvent(db, {
      actor: admin,
      teamId,
      action: "host.grant_set",
      targetType: "host_grant",
      targetId: grantId,
      details: {
        accountId,
        enrollmentId,
        before: current
          ? { enabled: current.enabled, profile: current.profile, version: current.version }
          : null,
        after: values,
      },
    });
    return toGrant(grant);
  });

  const listScopedHosts = Effect.fn("wsConnect.teamHosts.listScopedHosts")(
    function* (bearer: Bearer, scope: TeamScope) {
      const session = yield* scopedSession(bearer, scope.teamId);
      const { teamId, role } = session.membership;
      const rows = yield* db
        .select({ enrollment: enrollments.enrollment, link: enrollmentTeams, grant: grants })
        .from(enrollments)
        .innerJoin(enrollmentTeams, eq(enrollmentTeams.enrollmentId, enrollments.enrollmentId))
        .leftJoin(
          grants,
          and(
            eq(grants.enrollmentId, enrollmentTeams.enrollmentId),
            eq(grants.teamId, enrollmentTeams.teamId),
            eq(grants.accountId, session.userId),
            eq(grants.enabled, true),
          ),
        )
        .where(
          and(
            eq(enrollmentTeams.teamId, teamId),
            eq(enrollments.current, true),
            eq(enrollments.status, "active"),
            eq(enrollments.relayIssuer, signing.issuer),
            eq(enrollments.relayKeyThumbprint, signing.thumbprint),
            role === "admin" ? undefined : isNotNull(grants.grantId),
          ),
        )
        .orderBy(asc(enrollments.environmentId));
      const hosts: TeamHostScopedDirectory["hosts"][number][] = [];
      const links: NonNullable<TeamHostScopedDirectory["links"]>[number][] = [];
      for (const { enrollment, link, grant } of rows) {
        const scope = enrollment && approvedScope(enrollment, link);
        if (!enrollment || !scope) continue;
        const { environmentId, enrollmentId, origins } = enrollment;
        const { approvalId, profile } = scope;
        if (role === "admin") {
          links.push({
            teamId,
            environmentId,
            enrollmentId,
            approvalId,
            profile,
            permissions: TEAM_HOST_RELAY_PERMISSIONS[profile],
          });
        }
        if (grant && teamHostAllowsProfile(profile, grant.profile)) {
          hosts.push({
            environmentId,
            enrollmentId,
            origins,
            approvalId,
            grantId: grant.grantId,
            grantVersion: grant.version,
            profile: grant.profile,
            permissions: TEAM_HOST_RELAY_PERMISSIONS[grant.profile],
          });
        }
      }
      yield* decisionTime(session);
      return { teamId, hosts, ...(role === "admin" && { links }) };
    },
    withTransaction,
    persisted("list-hosts"),
  );

  const startLink = Effect.fn("wsConnect.teamHosts.startLink")(
    function* (bearer: Bearer, { teamId, enrollmentId }: HostScope, profile: TeamHostRelayProfile) {
      const actor = yield* scopedSession(bearer, teamId, "team");
      const scope = { enrollmentId, teamId: actor.membership.teamId };
      const enrollment = yield* extraLinkEnrollment(scope, "update");
      if (!teamHostAllowsProfile(enrollment.profile, profile)) {
        return yield* denied("team_host_profile_forbidden");
      }
      const approvalId = yield* random.uuidV4();
      const challengeId = yield* random.uuidV4();
      const iat = yield* decisionTime(actor);
      const exp = iat + TEAM_HOST_CHALLENGE_SECONDS;
      const permissions = TEAM_HOST_RELAY_PERMISSIONS[profile];
      const teamName = actor.membership.name;
      const link = {
        ...scope,
        environmentId: enrollment.environmentId,
        teamName,
        approvalId,
        profile,
        permissions,
      };
      const pending = {
        initiatingAccountId: actor.userId,
        teamName,
        approvalId,
        challengeId,
        issuedAt: iat,
        expiresAt: exp,
        profile,
      };
      const challenge = yield* signing.signLinkChallenge({
        ...link,
        iss: signing.issuer,
        aud: teamHostAudience(enrollment.environmentId),
        sub: actor.userId,
        jti: challengeId,
        iat,
        exp,
      });
      if (exp <= (yield* decisionTime(actor))) return yield* denied("team_host_conflict");
      yield* db
        .insert(linkChallenges)
        .values({ ...scope, ...pending })
        .onConflictDoUpdate({
          target: [linkChallenges.enrollmentId, linkChallenges.teamId],
          set: pending,
        });
      yield* appendAuditEvent(db, {
        actor,
        teamId: scope.teamId,
        action: "host.link_start",
        targetType: "host_link",
        targetId: enrollmentId,
        details: { after: { approvalId, profile } },
      });
      return { ...link, challenge, challengeExpiresAt: expiresAtIso(exp) };
    },
    withTransaction,
    persisted("start-link"),
  );

  const completeLink = Effect.fn("wsConnect.teamHosts.completeLink")(
    function* (
      bearer: Bearer,
      { teamId, enrollmentId }: HostScope,
      proof: Redacted.Redacted<string>,
    ) {
      const actor = yield* scopedSession(bearer, teamId, "team");
      const scope = { enrollmentId, teamId: actor.membership.teamId };
      const enrollment = yield* extraLinkEnrollment(scope, "update");
      const pending = yield* actorChallenge(scope, actor);
      const claims = yield* signing
        .verifyLinkApproval({
          proof,
          environmentId: enrollment.environmentId,
          environmentPublicKey: enrollment.environmentPublicKey,
        })
        .pipe(Effect.mapError(() => denied("team_host_link_proof_invalid")));
      if (
        !matchesLinkChallenge(
          claims,
          pending,
          enrollment,
          actor.membership.name,
          signing.thumbprint,
        )
      ) {
        return yield* denied("team_host_link_proof_invalid");
      }
      if (pending.expiresAt <= (yield* decisionTime(actor)))
        return yield* denied("team_host_conflict");

      const [previous] = yield* db.select().from(enrollmentTeams).where(linkKey(scope));
      const { approvalId, profile } = pending;
      const grantsRevoked = (yield* db
        .delete(grants)
        .where(and(eq(grants.enrollmentId, enrollmentId), eq(grants.teamId, scope.teamId)))
        .returning({ grantId: grants.grantId })).length;
      const approval = { approvalId, approvalProfile: profile };
      yield* db
        .insert(enrollmentTeams)
        .values({ ...scope, ...approval })
        .onConflictDoUpdate({
          target: [enrollmentTeams.enrollmentId, enrollmentTeams.teamId],
          set: approval,
        });
      yield* db.delete(linkChallenges).where(challengeKey(scope));
      yield* appendAuditEvent(db, {
        actor,
        teamId: scope.teamId,
        action: "host.link_approve",
        targetType: "host_link",
        targetId: enrollmentId,
        details: {
          before:
            previous?.approvalId && previous.approvalProfile
              ? { approvalId: previous.approvalId, profile: previous.approvalProfile }
              : null,
          after: { approvalId, profile },
          grantsRevoked,
        },
      });
      return {
        ...scope,
        environmentId: enrollment.environmentId,
        approvalId,
        profile,
        permissions: TEAM_HOST_RELAY_PERMISSIONS[profile],
      };
    },
    withTransaction,
    persisted("complete-link"),
  );

  const revokeLinks = Effect.fn("wsConnect.teamHosts.revokeLinks")(function* (
    enrollmentId: string,
    scope: { readonly detachTeamId: string } | { readonly keepAnchorTeamId: string },
  ) {
    const team = "detachTeamId" in scope ? scope.detachTeamId : undefined;
    const challengesRevoked = (yield* db
      .delete(linkChallenges)
      .where(
        and(
          eq(linkChallenges.enrollmentId, enrollmentId),
          team === undefined ? undefined : eq(linkChallenges.teamId, team),
        ),
      )
      .returning({ enrollmentId: linkChallenges.enrollmentId })).length;
    const grantsRevoked = yield* revokeTeamHostGrants(
      db,
      eq(grants.enrollmentId, enrollmentId),
      team === undefined ? undefined : eq(grants.teamId, team),
    );
    const linksRevoked = (yield* db
      .delete(enrollmentTeams)
      .where(
        and(
          eq(enrollmentTeams.enrollmentId, enrollmentId),
          "detachTeamId" in scope
            ? eq(enrollmentTeams.teamId, scope.detachTeamId)
            : ne(enrollmentTeams.teamId, scope.keepAnchorTeamId),
        ),
      )
      .returning({ teamId: enrollmentTeams.teamId })).length;
    return { challengesRevoked, grantsRevoked, linksRevoked };
  });

  const detachLink = Effect.fn("wsConnect.teamHosts.detachLink")(
    function* (bearer: Bearer, { teamId, enrollmentId }: HostScope) {
      const actor = yield* scopedSession(bearer, teamId, "team");
      const scope = { enrollmentId, teamId: actor.membership.teamId };
      yield* extraLinkEnrollment(scope, "update");
      yield* decisionTime(actor);
      const revoked = yield* revokeLinks(enrollmentId, { detachTeamId: scope.teamId });
      const detached = revoked.linksRevoked > 0 || revoked.challengesRevoked > 0;
      if (detached) {
        yield* appendAuditEvent(db, {
          actor,
          teamId: scope.teamId,
          action: "host.link_detach",
          targetType: "host_link",
          targetId: enrollmentId,
          details: revoked,
        });
      }
      return { ...scope, detached };
    },
    withTransaction,
    persisted("detach-link"),
  );

  const listScopedGrants = Effect.fn("wsConnect.teamHosts.listScopedGrants")(
    function* (bearer: Bearer, { teamId, enrollmentId }: HostScope) {
      const actor = yield* scopedSession(bearer, teamId, "team");
      const scope = { enrollmentId, teamId: actor.membership.teamId };
      const link = yield* approvedLink(scope, "share");
      if (!link) return yield* denied("team_host_not_found");
      const rows = yield* db
        .select()
        .from(grants)
        .where(and(eq(grants.enrollmentId, enrollmentId), eq(grants.teamId, scope.teamId)))
        .orderBy(asc(grants.accountId));
      yield* decisionTime(actor);
      const { approvalId } = link;
      return {
        approvalId,
        grants: rows.map((row) => ({ ...toGrant(row), teamId: scope.teamId, approvalId })),
      };
    },
    withTransaction,
    persisted("list-grants"),
  );

  const putScopedGrant = Effect.fn("wsConnect.teamHosts.putScopedGrant")(
    function* (
      bearer: Bearer,
      { teamId, enrollmentId, accountId }: HostScope & { readonly accountId: string },
      input: TeamHostPutScopedGrantRequest,
    ) {
      const actor = yield* scopedSession(bearer, teamId, "team", accountId);
      const scope = { enrollmentId, teamId: actor.membership.teamId };
      const enabled = yield* requireGrantSubject(scope.teamId, accountId, actor.subjectEnabled);
      if (input.enabled && !enabled) return yield* denied("team_host_grant_required");
      const link = yield* approvedLink(scope, "update");
      if (!link) return yield* denied("team_host_not_found");
      if (link.approvalId !== input.expectedApprovalId) return yield* denied("team_host_conflict");
      const grant = yield* saveGrant(actor, scope, accountId, input, link.profile);
      return { ...grant, teamId: scope.teamId, approvalId: link.approvalId };
    },
    withTransaction,
    persisted("put-grant"),
  );

  const issueScopedAssertion = Effect.fn("wsConnect.teamHosts.issueScopedAssertion")(
    function* (bearer: Bearer, input: TeamScope & AssertionRequest) {
      const session = yield* scopedSession(bearer, input.teamId);
      const { teamId } = session.membership;
      const { enrollmentId, environmentId } = input;
      const verified = yield* verifyAssertionProof(
        bearer,
        input,
        teamHostScopedAssertionPath(teamId, enrollmentId),
        session,
      );
      const { link, grant } = yield* scopedGrantForSession(
        { teamId, enrollmentId },
        session.userId,
      );
      if (link.enrollment.environmentId !== environmentId)
        return yield* denied("team_host_grant_required");
      const iat = yield* consumeAssertionProof(verified, session);
      const exp = Math.min(
        iat + TEAM_HOST_LEASE_SECONDS,
        Math.floor(session.expiresAtEpochMs / 1_000),
      );
      if (exp <= iat) return yield* denied("team_host_auth_invalid");
      const claims = {
        iss: signing.issuer,
        aud: teamHostAudience(environmentId),
        sub: session.userId,
        jti: yield* random.uuidV4(),
        iat,
        exp,
        teamId,
        environmentId,
        enrollmentId,
        grantId: grant.grantId,
        grantVersion: grant.version,
        profile: grant.profile,
        permissions: TEAM_HOST_RELAY_PERMISSIONS[grant.profile],
        cnf: { jkt: verified.thumbprint },
      };
      const { approvalId } = link;
      const assertion = yield* approvalId === null
        ? signing.signAssertion(claims)
        : signing.signScopedAssertion({ ...claims, approvalId });
      yield* recordAssertion(session, grant, approvalId);
      if ((yield* decisionTime(session)) >= Math.min(exp, iat + TEAM_HOST_REDEMPTION_SECONDS)) {
        return yield* denied("team_host_auth_invalid");
      }
      return { assertion, leaseExpiresAt: expiresAtIso(exp) };
    },
    withTransaction,
    persisted("issue-assertion"),
  );

  const listInstallationHosts = Effect.fn("wsConnect.teamHosts.listInstallationHosts")(
    function* <R>(
      bearer: Bearer,
      query: Effect.Effect<TeamHostAdminListQuery, Schema.SchemaError, R>,
    ) {
      // Authority, enrollments and links share a snapshot without taking row locks.
      yield* db.$client`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
      const session = yield* accounts.readSession(bearer);
      if (!session) return yield* denied("team_host_auth_invalid");
      yield* decisionTime(session);
      if (session.role !== "admin") return yield* denied("team_host_admin_required");
      const { cursor, limit = 50 } = yield* query.pipe(
        Effect.mapError(() => denied("team_host_query_invalid")),
      );
      const team = {
        teamId: wsConnectTeams.id,
        name: wsConnectTeams.name,
        archived: sql<boolean>`${wsConnectTeams.archivedAt} IS NOT NULL`,
      };
      const rows = yield* db
        .select({
          enrollmentId: enrollments.enrollmentId,
          environmentId: enrollments.environmentId,
          status: enrollments.status,
          revision: enrollments.revision,
          anchorTeam: team,
        })
        .from(enrollments)
        .innerJoin(wsConnectTeams, eq(wsConnectTeams.id, enrollments.anchorTeamId))
        .where(
          and(
            eq(enrollments.current, true),
            cursor === undefined ? undefined : gt(enrollments.enrollmentId, cursor),
          ),
        )
        .orderBy(asc(enrollments.enrollmentId))
        .limit(limit + 1);

      type HostLink = TeamHostAdminHostPage["hosts"][number]["links"][number];
      const hosts = rows.slice(0, limit).map((host) => {
        // Archiving a nonlegacy anchor removes its link row but preserves the anchor on the enrollment.
        const links: Array<HostLink> = [{ ...host.anchorTeam, approvalId: null }];
        return { ...host, links };
      });
      if (hosts.length > 0) {
        const byEnrollment = new Map(hosts.map((host) => [host.enrollmentId, host]));
        const links = yield* db
          .select({
            enrollmentId: enrollmentTeams.enrollmentId,
            link: { ...team, approvalId: enrollmentTeams.approvalId },
          })
          .from(enrollmentTeams)
          .innerJoin(wsConnectTeams, eq(wsConnectTeams.id, enrollmentTeams.teamId))
          .where(inArray(enrollmentTeams.enrollmentId, [...byEnrollment.keys()]))
          .orderBy(asc(enrollmentTeams.teamId));
        for (const { enrollmentId, link } of links) {
          const host = byEnrollment.get(enrollmentId);
          if (host && link.teamId !== host.anchorTeam.teamId) host.links.push(link);
        }
      }
      yield* decisionTime(session);
      return {
        hosts,
        nextCursor: rows.length > limit ? (hosts.at(-1)?.enrollmentId ?? null) : null,
      };
    },
    withTransaction,
    persisted("list-installation-hosts"),
  );

  const disableInstallationEnrollment = Effect.fn(
    "wsConnect.teamHosts.disableInstallationEnrollment",
  )(
    function* (bearer: Bearer, enrollmentId: string, expectedRevision: number) {
      const actor = yield* installationSession(bearer);
      const row = yield* enrollmentById(enrollmentId, "update");
      if (!row) return yield* denied("team_host_not_found");
      if (!row.current || row.status === "disabled" || row.revision !== expectedRevision) {
        return yield* denied("team_host_conflict");
      }
      yield* decisionTime(actor);
      const disabled = { status: "disabled" as const, revision: row.revision + 1 };
      yield* db
        .update(enrollments)
        .set({ ...disabled, current: false })
        .where(eq(enrollments.enrollmentId, enrollmentId));
      const revoked = yield* revokeLinks(enrollmentId, { keepAnchorTeamId: row.anchorTeamId });
      yield* appendAuditEvent(db, {
        actor,
        action: "host.disable",
        targetType: "host_enrollment",
        targetId: enrollmentId,
        details: {
          before: { revision: row.revision, status: row.status },
          after: disabled,
          ...revoked,
        },
      });
      return { enrollmentId, ...disabled };
    },
    withTransaction,
    persisted("disable-enrollment"),
  );

  return TeamHostAccess.of({
    authorizeBody,
    authorizeScopedBody,
    listHosts,
    issueAssertion,
    listEnrollments,
    startEnrollment,
    completeEnrollment,
    disableEnrollment,
    listGrants,
    putGrant,
    listScopedHosts,
    startLink,
    completeLink,
    detachLink,
    listScopedGrants,
    putScopedGrant,
    issueScopedAssertion,
    listInstallationHosts,
    disableInstallationEnrollment,
  });
});

export const layer = Layer.effect(TeamHostAccess, make).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
);
