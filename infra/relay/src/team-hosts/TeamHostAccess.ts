import { sha256 } from "@noble/hashes/sha2";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  TEAM_HOST_RELAY_PATH,
  TEAM_HOST_RELAY_PERMISSIONS,
  type TeamHostAssertionResponse,
  type TeamHostCompleteEnrollmentRequest,
  type TeamHostEnrollmentRecord,
  type TeamHostGrant,
  type TeamHostGrantedHost,
  type TeamHostPutGrantRequest,
  TeamHostRelayErrorCode,
  type TeamHostStartEnrollmentRequest,
  type TeamHostStartEnrollmentResponse,
} from "@t3tools/contracts/teamHostRelay";
import { DPOP_MAX_CLOCK_SKEW_SECONDS, verifyDpopProof } from "@t3tools/shared/dpop";
import { and, asc, eq, exists, ne } from "drizzle-orm";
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
} from "../persistence/wsTeamHostSchema.ts";
import { appendAuditEvent } from "../selfHosted/AuditRecord.ts";
import { legacyTeam, lockActiveLegacyMembership } from "../selfHosted/LegacyTeam.ts";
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
  "issue-assertion",
  "list-enrollments",
  "start-enrollment",
  "complete-enrollment",
  "disable-enrollment",
  "list-grants",
  "put-grant",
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
type GrantRow = typeof grants.$inferSelect;

export class TeamHostAccess extends Context.Service<
  TeamHostAccess,
  {
    readonly authorizeBody: (
      bearer: Bearer,
      admin?: AdminAuthority,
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
      input: {
        readonly enrollmentId: string;
        readonly environmentId: EnvironmentId;
        readonly requestPath: string;
        readonly proof: string | undefined;
      },
    ) => Effect.Effect<TeamHostAssertionResponse, Failure>;
    readonly listEnrollments: (bearer: Bearer) => Effect.Effect<
      {
        readonly teamId: string;
        readonly enrollments: ReadonlyArray<TeamHostEnrollmentRecord>;
      },
      Failure
    >;
    readonly startEnrollment: (
      bearer: Bearer,
      input: TeamHostStartEnrollmentRequest,
    ) => Effect.Effect<TeamHostStartEnrollmentResponse, Failure>;
    readonly completeEnrollment: (
      bearer: Bearer,
      enrollmentId: string,
      input: TeamHostCompleteEnrollmentRequest,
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
  const legacyEnrollment = and(
    eq(enrollments.anchorTeamId, teamId),
    exists(
      db
        .select({ enrollmentId: enrollmentTeams.enrollmentId })
        .from(enrollmentTeams)
        .where(
          and(
            eq(enrollmentTeams.enrollmentId, enrollments.enrollmentId),
            eq(enrollmentTeams.teamId, teamId),
          ),
        ),
    ),
  );
  const grantKey = (enrollmentId: string, accountId: string) =>
    and(
      eq(grants.enrollmentId, enrollmentId),
      eq(grants.teamId, teamId),
      eq(grants.accountId, accountId),
    );
  const findLegacyMembership = (userId: string) =>
    lockActiveLegacyMembership(db, userId).pipe(
      Effect.map((membership) => (membership?.teamId === teamId ? membership : undefined)),
    );

  const hasAdditionalTeamLinks = Effect.fn("wsConnect.teamHosts.hasAdditionalTeamLinks")(function* (
    enrollmentId: string,
  ) {
    const [otherLink] = yield* db
      .select({ teamId: enrollmentTeams.teamId })
      .from(enrollmentTeams)
      .where(
        and(eq(enrollmentTeams.enrollmentId, enrollmentId), ne(enrollmentTeams.teamId, teamId)),
      )
      .limit(1);
    return otherLink !== undefined;
  });

  const authenticate = Effect.fn("wsConnect.teamHosts.authenticate")(function* (
    bearer: Bearer,
    admin?: AdminAuthority,
    subjectId?: string,
  ) {
    const session = yield* accounts.lockSession(bearer, subjectId);
    if (!session) return yield* denied("team_host_auth_invalid");
    yield* decisionTime(session);
    const membership = yield* findLegacyMembership(session.userId);
    if (
      (admin === "installation" && (session.role !== "admin" || !membership)) ||
      (admin === "team" && membership?.role !== "admin")
    ) {
      return yield* denied("team_host_admin_required");
    }
    return { ...session, member: membership !== undefined };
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
  ) {
    const [row] = yield* db
      .select()
      .from(enrollments)
      .where(and(legacyEnrollment, eq(enrollments.enrollmentId, enrollmentId)))
      .for(lock);
    return row;
  });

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

      const row = yield* enrollmentById(enrollmentId, "share");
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
    function* (bearer: Bearer) {
      const admin = yield* authenticate(bearer, "installation");
      const rows = yield* db
        .select()
        .from(enrollments)
        .where(and(legacyEnrollment, eq(enrollments.current, true)))
        .orderBy(asc(enrollments.environmentId));
      yield* decisionTime(admin);
      return { teamId, enrollments: rows.map(toEnrollmentRecord) };
    },
    withTransaction,
    persisted("list-enrollments"),
  );

  const startEnrollment = Effect.fn("wsConnect.teamHosts.startEnrollment")(
    function* (
      bearer: Bearer,
      { environmentId, expectedRevision }: TeamHostStartEnrollmentRequest,
    ) {
      const admin = yield* authenticate(bearer, "installation");
      const [current] = yield* db
        .select()
        .from(enrollments)
        .where(
          and(
            legacyEnrollment,
            eq(enrollments.environmentId, environmentId),
            eq(enrollments.current, true),
          ),
        )
        .for("update");
      if ((current?.revision ?? 0) !== expectedRevision || current?.status === "active") {
        return yield* denied("team_host_conflict");
      }
      if (current) {
        if (yield* hasAdditionalTeamLinks(current.enrollmentId)) {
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
    function* (bearer: Bearer, enrollmentId: string, input: TeamHostCompleteEnrollmentRequest) {
      const admin = yield* authenticate(bearer, "installation");
      const row = yield* enrollmentById(enrollmentId, "update");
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
      const row = yield* enrollmentById(enrollmentId, "update");
      if (!row) return yield* denied("team_host_not_found");
      if (!row.current || row.status === "disabled" || row.revision !== expectedRevision) {
        return yield* denied("team_host_conflict");
      }
      if (yield* hasAdditionalTeamLinks(enrollmentId)) return yield* denied("team_host_conflict");
      yield* decisionTime(admin);
      const disabled = { status: "disabled" as const, revision: row.revision + 1 };
      yield* db.update(enrollments).set(disabled).where(eq(enrollments.enrollmentId, enrollmentId));
      yield* appendAuditEvent(db, {
        actor: admin,
        teamId,
        action: "host.disable",
        targetType: "host_enrollment",
        targetId: enrollmentId,
        details: { before: { revision: row.revision, status: row.status }, after: disabled },
      });
      return toEnrollmentRecord({ ...row, ...disabled });
    },
    withTransaction,
    persisted("disable-enrollment"),
  );

  const listGrants = Effect.fn("wsConnect.teamHosts.listGrants")(
    function* (bearer: Bearer, enrollmentId: string) {
      const admin = yield* authenticate(bearer, "team");
      const row = yield* enrollmentById(enrollmentId, "share");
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

      const row = yield* enrollmentById(enrollmentId, "update");
      if (!row) return yield* denied("team_host_not_found");
      if (
        !row.current ||
        row.status !== "active" ||
        !row.enrollment ||
        !hasCurrentSigningKey(row)
      ) {
        return yield* denied("team_host_conflict");
      }
      const key = grantKey(enrollmentId, accountId);
      const [current] = yield* db.select().from(grants).where(key);
      if ((current?.version ?? 0) !== input.expectedVersion)
        return yield* denied("team_host_conflict");
      const profile = input.profile ?? current?.profile ?? "viewer";
      if (profile === "trusted-operator" && row.enrollment.profile !== profile) {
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
    },
    withTransaction,
    persisted("put-grant"),
  );

  return TeamHostAccess.of({
    authorizeBody,
    listHosts,
    issueAssertion,
    listEnrollments,
    startEnrollment,
    completeEnrollment,
    disableEnrollment,
    listGrants,
    putGrant,
  });
});

export const layer = Layer.effect(TeamHostAccess, make).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
);
