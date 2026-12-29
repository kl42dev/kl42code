import { sha256 } from "@noble/hashes/sha2";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  PERSONAL_HOST_ASSERTION_SECONDS,
  PERSONAL_HOST_CHALLENGE_SECONDS,
} from "@t3tools/contracts/personalHostAccess";
import {
  personalHostAssertionPath,
  type PersonalHostAssertionResponse,
  type PersonalHostCompleteEnrollmentRequest,
  type PersonalHostEnrollmentRecord,
  type PersonalHostEntry,
  PersonalHostRelayErrorCode,
  type PersonalHostStartEnrollmentRequest,
  type PersonalHostStartEnrollmentResponse,
} from "@t3tools/contracts/personalHostRelay";
import { WS_CONNECT_PERSONAL_HOST_AUDIT_TARGET } from "@t3tools/contracts/wsConnectAudit";
import { DPOP_MAX_CLOCK_SKEW_SECONDS, verifyDpopProof } from "@t3tools/shared/dpop";
import { and, asc, eq, ne } from "drizzle-orm";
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
import { wsPersonalHostEnrollments as enrollments } from "../persistence/wsPersonalHostSchema.ts";
import { appendAuditEvent } from "../selfHosted/AuditRecord.ts";
import * as TeamHostAccounts from "../team-hosts/TeamHostAccounts.ts";
import { teamHostAudience } from "../team-hosts/teamHostProtocol.ts";
import * as TeamHostSigning from "../team-hosts/TeamHostSigning.ts";

type DecisionCode = Exclude<PersonalHostRelayErrorCode, "personal_host_internal">;
class PersonalHostDecisionError extends Schema.TaggedError<
  PersonalHostDecisionError,
  { readonly brand: unique symbol }
>()("PersonalHostDecisionError", { code: PersonalHostRelayErrorCode }) {
  override get message() {
    return "WS Connect personal host decision rejected.";
  }
}

const Operation = Schema.Literals([
  "authorize-body",
  "list-hosts",
  "list-enrollments",
  "start-enrollment",
  "complete-enrollment",
  "disable-enrollment",
  "issue-assertion",
]);
class PersonalHostSystemError extends Schema.TaggedError<
  PersonalHostSystemError,
  { readonly brand: unique symbol }
>()("PersonalHostSystemError", { operation: Operation, cause: Schema.Defect() }) {
  override get message() {
    return "WS Connect personal host operation failed.";
  }
}

type Failure = PersonalHostDecisionError | PersonalHostSystemError;
type Bearer = Redacted.Redacted<string>;
type EnrollmentRow = typeof enrollments.$inferSelect;

export class PersonalHostAccess extends Context.Service<
  PersonalHostAccess,
  {
    readonly authorizeBody: (bearer: Bearer) => Effect.Effect<void, Failure>;
    readonly listHosts: (
      bearer: Bearer,
    ) => Effect.Effect<{ readonly hosts: ReadonlyArray<PersonalHostEntry> }, Failure>;
    readonly listEnrollments: (
      bearer: Bearer,
    ) => Effect.Effect<
      { readonly enrollments: ReadonlyArray<PersonalHostEnrollmentRecord> },
      Failure
    >;
    readonly startEnrollment: (
      bearer: Bearer,
      input: PersonalHostStartEnrollmentRequest,
    ) => Effect.Effect<PersonalHostStartEnrollmentResponse, Failure>;
    readonly completeEnrollment: (
      bearer: Bearer,
      enrollmentId: string,
      input: PersonalHostCompleteEnrollmentRequest,
    ) => Effect.Effect<PersonalHostEnrollmentRecord, Failure>;
    readonly disableEnrollment: (
      bearer: Bearer,
      enrollmentId: string,
      expectedRevision: number,
    ) => Effect.Effect<PersonalHostEnrollmentRecord, Failure>;
    readonly issueAssertion: (
      bearer: Bearer,
      input: {
        readonly enrollmentId: string;
        readonly environmentId: EnvironmentId;
        readonly requestPath: string;
        readonly proof: string | undefined;
      },
    ) => Effect.Effect<PersonalHostAssertionResponse, Failure>;
  }
>()("t3code-relay/personal-hosts/PersonalHostAccess") {}

const denied = (code: DecisionCode) => new PersonalHostDecisionError({ code });
const isDecisionError = Schema.is(PersonalHostDecisionError);

const persisted =
  (operation: typeof Operation.Type) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.mapError(effect, (cause) =>
      isDecisionError(cause) ? cause : new PersonalHostSystemError({ operation, cause }),
    );

const expiresAtIso = (epochSeconds: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(epochSeconds * 1_000));
const digest = (value: string) => Base64Url.encode(sha256(new TextEncoder().encode(value)));
const sameOrder = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((item, index) => item === right[index]);

const toRecord = (row: EnrollmentRow): PersonalHostEnrollmentRecord => ({
  environmentId: row.environmentId,
  enrollmentId: row.enrollmentId,
  revision: row.revision,
  status: row.status,
  challengeExpiresAt: expiresAtIso(row.challengeExpiresAt),
  relayIssuer: row.relayIssuer,
  enrollment: row.enrollment,
});

const decisionTime = Effect.fn("wsConnect.personalHosts.decisionTime")(function* (session: {
  readonly expiresAtEpochMs: number;
}) {
  const now = yield* Clock.currentTimeMillis;
  if (session.expiresAtEpochMs <= now) return yield* denied("personal_host_auth_invalid");
  return Math.floor(now / 1_000);
});

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const { withTransaction } = yield* RelayDb.RelayTransactions;
  const accounts = yield* TeamHostAccounts.TeamHostAccounts;
  const signing = yield* TeamHostSigning.TeamHostSigning;
  const proofs = yield* DpopProofs.DpopProofReplay;
  const random = yield* SecureRandom.SecureRandom;

  const signedByCurrentKey = and(
    eq(enrollments.relayIssuer, signing.issuer),
    eq(enrollments.relayKeyThumbprint, signing.thumbprint),
  );

  const accountSession = Effect.fn("wsConnect.personalHosts.accountSession")(function* (
    bearer: Bearer,
  ) {
    const session = yield* accounts.lockSession(bearer);
    if (!session) return yield* denied("personal_host_auth_invalid");
    yield* decisionTime(session);
    return session;
  });

  // Another account's enrollment reads as missing, for an installation admin too.
  const ownedEnrollment = Effect.fn("wsConnect.personalHosts.ownedEnrollment")(function* (
    ownerAccountId: string,
    enrollmentId: string,
  ) {
    const [row] = yield* db
      .select()
      .from(enrollments)
      .where(
        and(
          eq(enrollments.enrollmentId, enrollmentId),
          eq(enrollments.ownerAccountId, ownerAccountId),
        ),
      )
      .for("share");
    if (!row) return yield* denied("personal_host_not_found");
    return row;
  });

  /**
   * Every change starts here: the environment lock, then the rows, then a decision on what they say
   * now. A row lock taken earlier could deadlock, and a row read earlier could be stale.
   */
  const lockOwnedEnvironment = Effect.fn("wsConnect.personalHosts.lockOwnedEnvironment")(function* (
    ownerAccountId: string,
    environmentId: EnvironmentId,
  ) {
    yield* db.$client`
      SELECT pg_advisory_xact_lock(hashtextextended(${`personal-host:${environmentId}`}, 0))
    `;
    const rows = yield* db
      .select()
      .from(enrollments)
      .where(
        and(
          eq(enrollments.ownerAccountId, ownerAccountId),
          eq(enrollments.environmentId, environmentId),
        ),
      )
      .orderBy(asc(enrollments.revision))
      .for("update");
    return { rows, revision: rows.at(-1)?.revision ?? 0 };
  });

  const lockOwnedEnrollment = Effect.fn("wsConnect.personalHosts.lockOwnedEnrollment")(function* (
    ownerAccountId: string,
    enrollmentId: string,
  ) {
    // An enrollment never changes environment, so this read needs no lock to name the right one.
    const [target] = yield* db
      .select({ environmentId: enrollments.environmentId })
      .from(enrollments)
      .where(
        and(
          eq(enrollments.enrollmentId, enrollmentId),
          eq(enrollments.ownerAccountId, ownerAccountId),
        ),
      );
    if (!target) return yield* denied("personal_host_not_found");
    const { rows, revision } = yield* lockOwnedEnvironment(ownerAccountId, target.environmentId);
    const row = rows.find((candidate) => candidate.enrollmentId === enrollmentId);
    if (!row) return yield* denied("personal_host_not_found");
    return { row, revision };
  });

  const activeElsewhere = Effect.fn("wsConnect.personalHosts.activeElsewhere")(function* (
    ownerAccountId: string,
    environmentId: EnvironmentId,
  ) {
    const [row] = yield* db
      .select({ enrollmentId: enrollments.enrollmentId })
      .from(enrollments)
      .where(
        and(
          eq(enrollments.environmentId, environmentId),
          eq(enrollments.status, "active"),
          ne(enrollments.ownerAccountId, ownerAccountId),
        ),
      );
    return row !== undefined;
  });

  const removeOwned = (
    ownerAccountId: string,
    environmentId: EnvironmentId,
    which: "active" | "inactive",
  ) =>
    db
      .delete(enrollments)
      .where(
        and(
          eq(enrollments.ownerAccountId, ownerAccountId),
          eq(enrollments.environmentId, environmentId),
          which === "active" ? eq(enrollments.status, "active") : ne(enrollments.status, "active"),
        ),
      );

  const authorizeBody = Effect.fn("wsConnect.personalHosts.authorizeBody")(
    function* (bearer: Bearer) {
      yield* accountSession(bearer);
    },
    withTransaction,
    persisted("authorize-body"),
  );

  const listHosts = Effect.fn("wsConnect.personalHosts.listHosts")(
    function* (bearer: Bearer) {
      const owner = yield* accountSession(bearer);
      const rows = yield* db
        .select()
        .from(enrollments)
        .where(
          and(
            eq(enrollments.ownerAccountId, owner.userId),
            eq(enrollments.status, "active"),
            signedByCurrentKey,
          ),
        )
        .orderBy(asc(enrollments.environmentId));
      yield* decisionTime(owner);
      return {
        hosts: rows.flatMap(({ environmentId, enrollmentId, revision, enrollment }) =>
          enrollment
            ? [
                {
                  environmentId,
                  enrollmentId,
                  revision,
                  label: enrollment.label,
                  origins: enrollment.origins,
                  hostKeyThumbprint: enrollment.hostKeyThumbprint,
                },
              ]
            : [],
        ),
      };
    },
    withTransaction,
    persisted("list-hosts"),
  );

  const listEnrollments = Effect.fn("wsConnect.personalHosts.listEnrollments")(
    function* (bearer: Bearer) {
      const owner = yield* accountSession(bearer);
      const rows = yield* db
        .select()
        .from(enrollments)
        .where(eq(enrollments.ownerAccountId, owner.userId))
        .orderBy(asc(enrollments.environmentId), asc(enrollments.revision));
      yield* decisionTime(owner);
      return { enrollments: rows.map(toRecord) };
    },
    withTransaction,
    persisted("list-enrollments"),
  );

  const startEnrollment = Effect.fn("wsConnect.personalHosts.startEnrollment")(
    function* (
      bearer: Bearer,
      { environmentId, expectedRevision }: PersonalHostStartEnrollmentRequest,
    ) {
      const owner = yield* accountSession(bearer);
      const current = yield* lockOwnedEnvironment(owner.userId, environmentId);
      if (current.revision !== expectedRevision) return yield* denied("personal_host_conflict");
      if (yield* activeElsewhere(owner.userId, environmentId)) {
        return yield* denied("personal_host_owned_by_another_account");
      }
      yield* removeOwned(owner.userId, environmentId, "inactive");

      const enrollmentId = yield* random.uuidV4();
      const challengeId = yield* random.uuidV4();
      const revision = expectedRevision + 1;
      const iat = yield* decisionTime(owner);
      const exp = iat + PERSONAL_HOST_CHALLENGE_SECONDS;
      const created = yield* db
        .insert(enrollments)
        .values({
          enrollmentId,
          environmentId,
          ownerAccountId: owner.userId,
          revision,
          status: "pending",
          challengeId,
          challengeIssuedAt: iat,
          challengeExpiresAt: exp,
          relayIssuer: signing.issuer,
          relayKeyThumbprint: signing.thumbprint,
        })
        .onConflictDoNothing()
        .returning({ enrollmentId: enrollments.enrollmentId });
      if (created.length === 0) return yield* denied("personal_host_conflict");

      const challenge = yield* signing.signPersonalChallenge({
        iss: signing.issuer,
        aud: teamHostAudience(environmentId),
        sub: owner.userId,
        jti: challengeId,
        iat,
        exp,
        environmentId,
        enrollmentId,
        revision,
      });
      return {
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

  const completeEnrollment = Effect.fn("wsConnect.personalHosts.completeEnrollment")(
    function* (bearer: Bearer, enrollmentId: string, input: PersonalHostCompleteEnrollmentRequest) {
      const owner = yield* accountSession(bearer);
      const { row } = yield* lockOwnedEnrollment(owner.userId, enrollmentId);
      if (
        row.status === "disabled" ||
        row.relayIssuer !== signing.issuer ||
        row.relayKeyThumbprint !== signing.thumbprint
      ) {
        return yield* denied("personal_host_conflict");
      }
      const acceptanceDigest = digest(Redacted.value(input.proof));
      if (row.status === "active") {
        // A client that lost the reply repeats the same request and gets the same answer.
        if (
          row.enrollment &&
          row.revision === input.expectedRevision + 1 &&
          row.acceptanceDigest === acceptanceDigest &&
          row.enrollment.hostKeyThumbprint === input.reviewedHostKeyThumbprint &&
          row.enrollment.label === input.reviewedLabel &&
          sameOrder(row.enrollment.origins, input.reviewedOrigins)
        ) {
          yield* decisionTime(owner);
          return toRecord(row);
        }
        return yield* denied("personal_host_conflict");
      }
      if (
        row.revision !== input.expectedRevision ||
        row.challengeExpiresAt <= (yield* decisionTime(owner))
      ) {
        return yield* denied("personal_host_conflict");
      }

      const proof = yield* signing
        .verifyPersonalAcceptance({ proof: input.proof, environmentId: row.environmentId })
        .pipe(Effect.mapError(() => denied("personal_host_enrollment_proof_invalid")));
      if (
        proof.sub !== row.environmentId ||
        proof.environmentId !== row.environmentId ||
        proof.enrollmentId !== enrollmentId ||
        proof.jti !== enrollmentId ||
        proof.accountId !== owner.userId ||
        proof.challengeId !== row.challengeId ||
        proof.relayKeyThumbprint !== row.relayKeyThumbprint ||
        proof.iat !== row.challengeIssuedAt ||
        proof.exp !== row.challengeExpiresAt ||
        proof.hostKeyThumbprint !== input.reviewedHostKeyThumbprint ||
        proof.label !== input.reviewedLabel ||
        !sameOrder(proof.origins, input.reviewedOrigins)
      ) {
        return yield* denied("personal_host_enrollment_proof_invalid");
      }

      if (yield* activeElsewhere(owner.userId, row.environmentId)) {
        return yield* denied("personal_host_owned_by_another_account");
      }
      if (row.challengeExpiresAt <= (yield* decisionTime(owner))) {
        return yield* denied("personal_host_conflict");
      }
      yield* removeOwned(owner.userId, row.environmentId, "active");
      const accepted = {
        status: "active" as const,
        revision: row.revision + 1,
        acceptanceDigest,
        enrollment: {
          label: proof.label,
          origins: proof.origins,
          relayIssuer: signing.issuer,
          relaySigningPublicKey: signing.publicKey,
          hostKeyThumbprint: proof.hostKeyThumbprint,
          environmentPublicKey: proof.environmentPublicKey,
        },
      };
      yield* db.update(enrollments).set(accepted).where(eq(enrollments.enrollmentId, enrollmentId));
      yield* appendAuditEvent(db, {
        actor: owner,
        action: "personal_host.enrolled",
        targetType: WS_CONNECT_PERSONAL_HOST_AUDIT_TARGET,
        targetId: enrollmentId,
        details: {
          environmentId: row.environmentId,
          before: { revision: row.revision, status: row.status },
          after: { revision: accepted.revision, status: accepted.status },
        },
      });
      return toRecord({ ...row, ...accepted });
    },
    withTransaction,
    persisted("complete-enrollment"),
  );

  const disableEnrollment = Effect.fn("wsConnect.personalHosts.disableEnrollment")(
    function* (bearer: Bearer, enrollmentId: string, expectedRevision: number) {
      const owner = yield* accountSession(bearer);
      const { row, revision } = yield* lockOwnedEnrollment(owner.userId, enrollmentId);
      const { environmentId } = row;
      if (row.status === "disabled" || row.revision !== expectedRevision) {
        return yield* denied("personal_host_conflict");
      }
      yield* decisionTime(owner);
      // Disabling the active row also drops a re-enrollment that is still pending.
      if (row.status === "active") yield* removeOwned(owner.userId, environmentId, "inactive");
      const disabled = { status: "disabled" as const, revision: revision + 1 };
      yield* db.update(enrollments).set(disabled).where(eq(enrollments.enrollmentId, enrollmentId));
      yield* appendAuditEvent(db, {
        actor: owner,
        action: "personal_host.disabled",
        targetType: WS_CONNECT_PERSONAL_HOST_AUDIT_TARGET,
        targetId: enrollmentId,
        details: {
          environmentId,
          before: { revision: row.revision, status: row.status },
          after: disabled,
        },
      });
      return toRecord({ ...row, ...disabled });
    },
    withTransaction,
    persisted("disable-enrollment"),
  );

  const issueAssertion: PersonalHostAccess["Service"]["issueAssertion"] = Effect.fn(
    "wsConnect.personalHosts.issueAssertion",
  )(
    function* (bearer, { enrollmentId, environmentId, requestPath, proof }) {
      const owner = yield* accountSession(bearer);
      const path = personalHostAssertionPath(enrollmentId);
      if (requestPath !== path || !proof || proof.length > 4_096) {
        return yield* denied("personal_host_proof_invalid");
      }
      const verified = verifyDpopProof({
        proof,
        method: "POST",
        url: `${signing.issuer}${path}`,
        expectedAccessToken: Redacted.value(bearer),
        nowEpochSeconds: yield* decisionTime(owner),
      });
      if (!verified.ok) return yield* denied("personal_host_proof_invalid");

      const row = yield* ownedEnrollment(owner.userId, enrollmentId);
      if (
        row.status !== "active" ||
        row.environmentId !== environmentId ||
        row.relayIssuer !== signing.issuer ||
        row.relayKeyThumbprint !== signing.thumbprint
      ) {
        return yield* denied("personal_host_not_found");
      }
      const consumed = yield* proofs.consume({
        thumbprint: verified.thumbprint,
        jti: `personal-host:${digest(verified.jti)}`,
        iat: verified.iat,
        expiresAt: DateTime.makeUnsafe((verified.iat + DPOP_MAX_CLOCK_SKEW_SECONDS + 1) * 1_000),
      });
      const iat = yield* decisionTime(owner);
      if (!consumed || Math.abs(iat - verified.iat) > DPOP_MAX_CLOCK_SKEW_SECONDS) {
        return yield* denied("personal_host_proof_invalid");
      }
      const exp = Math.min(
        iat + PERSONAL_HOST_ASSERTION_SECONDS,
        Math.floor(owner.expiresAtEpochMs / 1_000),
      );
      if (exp <= iat) return yield* denied("personal_host_auth_invalid");
      const assertion = yield* signing.signPersonalAssertion({
        iss: signing.issuer,
        aud: teamHostAudience(environmentId),
        sub: owner.userId,
        jti: yield* random.uuidV4(),
        iat,
        exp,
        environmentId,
        enrollmentId,
        cnf: { jkt: verified.thumbprint },
      });
      return { assertion, expiresAt: expiresAtIso(exp) };
    },
    withTransaction,
    persisted("issue-assertion"),
  );

  return PersonalHostAccess.of({
    authorizeBody,
    listHosts,
    listEnrollments,
    startEnrollment,
    completeEnrollment,
    disableEnrollment,
    issueAssertion,
  });
});

export const layer = Layer.effect(PersonalHostAccess, make).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
);
