import {
  TeamHostApprovedLink,
  TeamHostApprovalId,
  type TeamHostConfirmRequest,
  TeamHostEnrollment,
  TeamHostEnrollmentId,
  TeamHostProfile,
  TeamHostTeamId,
  teamHostAllowsProfile,
} from "@t3tools/contracts/teamHostAccess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { PersistenceDecodeError, PersistenceSqlError } from "./Errors.ts";

type PersistenceError = PersistenceDecodeError | PersistenceSqlError;

export class TeamHostEnrollments extends Context.Service<
  TeamHostEnrollments,
  {
    readonly changes: Stream.Stream<void>;
    readonly current: Effect.Effect<Option.Option<TeamHostEnrollment>, PersistenceError>;
    readonly enroll: (input: {
      readonly enrollment: TeamHostEnrollment;
      readonly challengeDigest: string;
      readonly expiresAtSeconds: number;
    }) => Effect.Effect<"accepted" | "expired" | "conflict", PersistenceError>;
    readonly confirm: (input: TeamHostConfirmRequest) => Effect.Effect<boolean, PersistenceError>;
    readonly isActive: (
      id: TeamHostEnrollmentId,
      requireConfirmation: boolean,
    ) => Effect.Effect<boolean, PersistenceError>;
    readonly remove: (
      id: TeamHostEnrollmentId,
      now: DateTime.Utc,
    ) => Effect.Effect<boolean, PersistenceError>;
    readonly listLinks: (
      enrollmentId: TeamHostEnrollmentId,
    ) => Effect.Effect<ReadonlyArray<TeamHostApprovedLink>, PersistenceError>;
    readonly activeLink: (
      enrollmentId: TeamHostEnrollmentId,
      teamId: TeamHostTeamId,
    ) => Effect.Effect<Option.Option<TeamHostApprovedLink>, PersistenceError>;
    readonly isLinkActive: (input: {
      readonly enrollmentId: TeamHostEnrollmentId;
      readonly teamId: TeamHostTeamId;
      readonly approvalId: TeamHostApprovalId;
      readonly profile: TeamHostProfile;
    }) => Effect.Effect<boolean, PersistenceError>;
    readonly approveLink: (input: {
      readonly link: TeamHostApprovedLink;
      readonly challengeJti: string;
      readonly challengeDigest: string;
      readonly expiresAtSeconds: number;
      readonly now: DateTime.Utc;
    }) => Effect.Effect<
      | { readonly status: "accepted"; readonly superseded: boolean }
      | { readonly status: "expired" | "conflict" },
      PersistenceError
    >;
    readonly detachLink: (input: {
      readonly enrollmentId: TeamHostEnrollmentId;
      readonly teamId: TeamHostTeamId;
      readonly now: DateTime.Utc;
    }) => Effect.Effect<"detached" | "absent" | "conflict", PersistenceError>;
    readonly consume: (input: {
      readonly kind: "assertion" | "dpop";
      readonly namespace: string;
      readonly jti: string;
      readonly expiresAt: DateTime.Utc;
    }) => Effect.Effect<boolean, PersistenceError>;
    readonly pruneReplay: (before: DateTime.Utc) => Effect.Effect<void, PersistenceError>;
  }
>()("t3/persistence/TeamHostEnrollments") {}

const enrollmentJson = Schema.fromJsonString(TeamHostEnrollment);
const encodeEnrollment = Schema.encodeEffect(enrollmentJson);
const decodeEnrollment = Schema.decodeUnknownEffect(enrollmentJson);
const permissionsJsonSchema = Schema.fromJsonString(TeamHostApprovedLink.fields.permissions);
const encodePermissions = Schema.encodeEffect(permissionsJsonSchema);
const decodePermissions = Schema.decodeUnknownEffect(permissionsJsonSchema);
const decodeApprovedLink = Schema.decodeUnknownEffect(TeamHostApprovedLink);
const isTeamHostProfile = Schema.is(TeamHostProfile);

const sqlError = (operation: string) => (cause: unknown) =>
  new PersistenceSqlError({ operation, cause });

interface LinkDbRow {
  readonly enrollmentId: string;
  readonly teamId: string;
  readonly teamName: string;
  readonly approvalId: string;
  readonly profile: string;
  readonly permissionsJson: string;
  readonly fullAccess: number;
  readonly approvedAt: string;
}

const decodeLinkRow = Effect.fnUntraced(function* (operation: string, row: LinkDbRow) {
  const permissions = yield* decodePermissions(row.permissionsJson).pipe(
    Effect.mapError((cause) => PersistenceDecodeError.fromSchemaError(operation, cause)),
  );
  return yield* decodeApprovedLink({
    enrollmentId: row.enrollmentId,
    teamId: row.teamId,
    teamName: row.teamName,
    approvalId: row.approvalId,
    profile: row.profile,
    permissions,
    fullAccess: row.fullAccess === 1,
    approvedAt: row.approvedAt,
  }).pipe(Effect.mapError((cause) => PersistenceDecodeError.fromSchemaError(operation, cause)));
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const changes = yield* PubSub.unbounded<void>();
  const changed = sql.afterCommit(PubSub.publish(changes, undefined).pipe(Effect.asVoid));

  const current = Effect.gen(function* () {
    const [row] = yield* sql<{ readonly enrollmentJson: string; readonly fullAccess: number }>`
      SELECT enrollment_json AS "enrollmentJson", full_access AS "fullAccess"
      FROM auth_team_host_enrollments WHERE removed_at IS NULL
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(sqlError("TeamHostEnrollments.current")));
    if (row === undefined) return Option.none();
    return yield* decodeEnrollment(row.enrollmentJson).pipe(
      Effect.map((enrollment) => Option.some({ ...enrollment, fullAccess: row.fullAccess === 1 })),
      Effect.mapError((cause) =>
        PersistenceDecodeError.fromSchemaError("TeamHostEnrollments.current", cause),
      ),
    );
  });

  // Already covered by the enclosing write operation span.
  const activeEnrollmentForWrite = Effect.fnUntraced(function* (
    operation: string,
    enrollmentId: TeamHostEnrollmentId,
  ) {
    const [row] = yield* sql<{ readonly enrollmentJson: string }>`
        SELECT enrollment_json AS "enrollmentJson"
        FROM auth_team_host_enrollments
        WHERE enrollment_id = ${enrollmentId} AND removed_at IS NULL
      `.pipe(Effect.mapError(sqlError(operation)));
    if (row === undefined) return Option.none<TeamHostEnrollment>();
    return yield* decodeEnrollment(row.enrollmentJson).pipe(
      Effect.asSome,
      Effect.mapError((cause) => PersistenceDecodeError.fromSchemaError(operation, cause)),
    );
  });

  const enroll: TeamHostEnrollments["Service"]["enroll"] = Effect.fn("TeamHostEnrollments.enroll")(
    function* ({ enrollment, challengeDigest, expiresAtSeconds }) {
      const encoded = yield* encodeEnrollment(enrollment).pipe(
        Effect.mapError((cause) =>
          PersistenceDecodeError.fromSchemaError("TeamHostEnrollments.enroll", cause),
        ),
      );
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            if (now.epochMilliseconds >= expiresAtSeconds * 1_000) return "expired" as const;
            yield* sql`
          INSERT INTO auth_team_host_enrollments (enrollment_id, enrollment_json, challenge_digest)
          VALUES (${enrollment.enrollmentId}, ${encoded}, ${challengeDigest})
          ON CONFLICT DO NOTHING
        `;
            const [row] = yield* sql`
          SELECT 1 FROM auth_team_host_enrollments
          WHERE enrollment_id = ${enrollment.enrollmentId} AND removed_at IS NULL
            AND enrollment_json = ${encoded} AND challenge_digest = ${challengeDigest}
        `;
            if (row === undefined) return "conflict" as const;
            yield* changed;
            return "accepted" as const;
          }),
        )
        .pipe(Effect.mapError(sqlError("TeamHostEnrollments.enroll")));
    },
  );

  const confirm = Effect.fn("TeamHostEnrollments.confirm")(function* ({
    enrollmentId,
    teamId,
    approvalId,
  }: TeamHostConfirmRequest) {
    const rows = yield* (
      approvalId === undefined
        ? sql`UPDATE auth_team_host_enrollments SET full_access = 1
          WHERE enrollment_id = ${enrollmentId} AND removed_at IS NULL
            AND json_extract(enrollment_json, '$.teamId') = ${teamId}
            AND json_extract(enrollment_json, '$.profile') = 'trusted-operator'
          RETURNING enrollment_id`
        : sql`UPDATE auth_team_host_links SET full_access = 1
          WHERE enrollment_id = ${enrollmentId} AND team_id = ${teamId}
            AND approval_id = ${approvalId} AND removed_at IS NULL AND profile = 'trusted-operator'
          RETURNING approval_id`
    ).pipe(Effect.mapError(sqlError("TeamHostEnrollments.confirm")));
    if (rows.length === 1) yield* changed;
    return rows.length === 1;
  });

  const isActive = Effect.fn("TeamHostEnrollments.isActive")(function* (
    id: TeamHostEnrollmentId,
    requireConfirmation: boolean,
  ) {
    const rows = yield* sql`
      SELECT 1 FROM auth_team_host_enrollments WHERE enrollment_id = ${id} AND removed_at IS NULL
        AND (full_access = 1 OR ${requireConfirmation ? 1 : 0} = 0)
    `.pipe(Effect.mapError(sqlError("TeamHostEnrollments.isActive")));
    return rows.length === 1;
  });

  const remove = Effect.fn("TeamHostEnrollments.remove")(function* (
    id: TeamHostEnrollmentId,
    now: DateTime.Utc,
  ) {
    const removedAt = DateTime.formatIso(now);
    const rows = yield* sql`
      UPDATE auth_team_host_enrollments
      SET removed_at = coalesce(removed_at, ${removedAt}), enrollment_json = 'null', challenge_digest = ''
      WHERE enrollment_id = ${id} RETURNING enrollment_id
    `.pipe(Effect.mapError(sqlError("TeamHostEnrollments.remove")));
    if (rows.length === 1) {
      yield* sql`
        UPDATE auth_team_host_links
        SET removed_at = coalesce(removed_at, ${removedAt})
        WHERE enrollment_id = ${id} AND removed_at IS NULL
      `.pipe(Effect.mapError(sqlError("TeamHostEnrollments.removeLinks")));
      yield* changed;
    }
    return rows.length === 1;
  });

  const listLinks: TeamHostEnrollments["Service"]["listLinks"] = Effect.fn(
    "TeamHostEnrollments.listLinks",
  )(function* (enrollmentId) {
    const rows = yield* sql<LinkDbRow>`
      SELECT
        enrollment_id AS "enrollmentId",
        team_id AS "teamId",
        team_name AS "teamName",
        approval_id AS "approvalId",
        profile AS "profile",
        permissions_json AS "permissionsJson",
        full_access AS "fullAccess",
        approved_at AS "approvedAt"
      FROM auth_team_host_links
      WHERE enrollment_id = ${enrollmentId} AND removed_at IS NULL
      ORDER BY approved_at ASC, team_id ASC
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(sqlError("TeamHostEnrollments.listLinks")));
    return yield* Effect.forEach(rows, (row) =>
      decodeLinkRow("TeamHostEnrollments.listLinks", row),
    );
  });

  const activeLink: TeamHostEnrollments["Service"]["activeLink"] = Effect.fn(
    "TeamHostEnrollments.activeLink",
  )(function* (enrollmentId, teamId) {
    const [row] = yield* sql<LinkDbRow>`
      SELECT
        enrollment_id AS "enrollmentId",
        team_id AS "teamId",
        team_name AS "teamName",
        approval_id AS "approvalId",
        profile AS "profile",
        permissions_json AS "permissionsJson",
        full_access AS "fullAccess",
        approved_at AS "approvedAt"
      FROM auth_team_host_links
      WHERE enrollment_id = ${enrollmentId} AND team_id = ${teamId} AND removed_at IS NULL
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(sqlError("TeamHostEnrollments.activeLink")));
    if (row === undefined) return Option.none();
    return Option.some(yield* decodeLinkRow("TeamHostEnrollments.activeLink", row));
  });

  const isLinkActive: TeamHostEnrollments["Service"]["isLinkActive"] = Effect.fn(
    "TeamHostEnrollments.isLinkActive",
  )(function* ({ enrollmentId, teamId, approvalId, profile }) {
    const [row] = yield* sql<{ readonly profile: string }>`
      SELECT profile
      FROM auth_team_host_links
      WHERE enrollment_id = ${enrollmentId}
        AND team_id = ${teamId}
        AND approval_id = ${approvalId}
        AND full_access = 1 AND removed_at IS NULL
    `.pipe(Effect.mapError(sqlError("TeamHostEnrollments.isLinkActive")));
    return (
      row !== undefined &&
      isTeamHostProfile(row.profile) &&
      teamHostAllowsProfile(row.profile, profile)
    );
  });

  const approveLink: TeamHostEnrollments["Service"]["approveLink"] = Effect.fn(
    "TeamHostEnrollments.approveLink",
  )(function* ({ link, challengeJti, challengeDigest, expiresAtSeconds, now }) {
    if (now.epochMilliseconds >= expiresAtSeconds * 1_000) {
      return { status: "expired" as const };
    }
    const enrollment = yield* activeEnrollmentForWrite(
      "TeamHostEnrollments.approveLink",
      link.enrollmentId,
    );
    if (
      Option.isNone(enrollment) ||
      enrollment.value.teamId === link.teamId ||
      !teamHostAllowsProfile(enrollment.value.profile, link.profile)
    ) {
      return { status: "conflict" as const };
    }
    const existingReuse = yield* sql`
      SELECT 1 FROM auth_team_host_links
      WHERE approval_id = ${link.approvalId}
        OR (enrollment_id = ${link.enrollmentId} AND challenge_jti = ${challengeJti})
        OR (enrollment_id = ${link.enrollmentId} AND challenge_digest = ${challengeDigest})
      LIMIT 1
    `.pipe(Effect.mapError(sqlError("TeamHostEnrollments.approveLink.reuse")));
    if (existingReuse.length > 0) {
      return { status: "conflict" as const };
    }
    const approvedAt = DateTime.formatIso(link.approvedAt);
    const permissionsJson = yield* encodePermissions(link.permissions).pipe(
      Effect.mapError((cause) =>
        PersistenceDecodeError.fromSchemaError("TeamHostEnrollments.approveLink", cause),
      ),
    );
    const supersededRows = yield* sql`
      UPDATE auth_team_host_links
      SET removed_at = ${DateTime.formatIso(now)}
      WHERE enrollment_id = ${link.enrollmentId} AND team_id = ${link.teamId} AND removed_at IS NULL
      RETURNING approval_id
    `.pipe(Effect.mapError(sqlError("TeamHostEnrollments.approveLink.supersede")));
    const inserted = yield* sql`
      INSERT INTO auth_team_host_links (
        enrollment_id,
        approval_id,
        team_id,
        team_name,
        profile,
        permissions_json,
        challenge_jti,
        challenge_digest,
        approved_at,
        removed_at
      )
      VALUES (
        ${link.enrollmentId},
        ${link.approvalId},
        ${link.teamId},
        ${link.teamName},
        ${link.profile},
        ${permissionsJson},
        ${challengeJti},
        ${challengeDigest},
        ${approvedAt},
        NULL
      )
      ON CONFLICT DO NOTHING
      RETURNING approval_id
    `.pipe(Effect.mapError(sqlError("TeamHostEnrollments.approveLink.insert")));
    if (inserted.length !== 1) {
      return { status: "conflict" as const };
    }
    yield* changed;
    return { status: "accepted" as const, superseded: supersededRows.length > 0 };
  });

  const detachLink: TeamHostEnrollments["Service"]["detachLink"] = Effect.fn(
    "TeamHostEnrollments.detachLink",
  )(function* ({ enrollmentId, teamId, now }) {
    const enrollment = yield* activeEnrollmentForWrite(
      "TeamHostEnrollments.detachLink",
      enrollmentId,
    );
    if (Option.isNone(enrollment) || enrollment.value.teamId === teamId) {
      return "conflict" as const;
    }
    const rows = yield* sql`
      UPDATE auth_team_host_links
      SET removed_at = ${DateTime.formatIso(now)}
      WHERE enrollment_id = ${enrollmentId} AND team_id = ${teamId} AND removed_at IS NULL
      RETURNING approval_id
    `.pipe(Effect.mapError(sqlError("TeamHostEnrollments.detachLink")));
    if (rows.length === 0) return "absent" as const;
    yield* changed;
    return "detached" as const;
  });

  const consume: TeamHostEnrollments["Service"]["consume"] = Effect.fn(
    "TeamHostEnrollments.consume",
  )(function* ({ kind, namespace, jti, expiresAt }) {
    const rows = yield* sql`
        INSERT INTO auth_team_host_replay_uses (kind, namespace, jti, expires_at)
        VALUES (${kind}, ${namespace}, ${jti}, ${DateTime.formatIso(expiresAt)})
        ON CONFLICT DO NOTHING RETURNING jti
      `.pipe(Effect.mapError(sqlError("TeamHostEnrollments.consume")));
    return rows.length === 1;
  });

  const pruneReplay = Effect.fn("TeamHostEnrollments.pruneReplay")(function* (
    before: DateTime.Utc,
  ) {
    yield* sql`DELETE FROM auth_team_host_replay_uses WHERE expires_at < ${DateTime.formatIso(before)}`.pipe(
      Effect.mapError(sqlError("TeamHostEnrollments.pruneReplay")),
    );
  });

  return TeamHostEnrollments.of({
    changes: Stream.fromPubSub(changes),
    current,
    enroll,
    isActive,
    confirm,
    remove,
    listLinks,
    activeLink,
    isLinkActive,
    approveLink,
    detachLink,
    consume,
    pruneReplay,
  });
});

export const layer = Layer.effect(TeamHostEnrollments, make);
