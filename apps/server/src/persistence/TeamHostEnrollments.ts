import { TeamHostEnrollment, TeamHostEnrollmentId } from "@t3tools/contracts/teamHostAccess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { PersistenceDecodeError, PersistenceSqlError } from "./Errors.ts";

type PersistenceError = PersistenceDecodeError | PersistenceSqlError;

export class TeamHostEnrollments extends Context.Service<
  TeamHostEnrollments,
  {
    readonly current: Effect.Effect<Option.Option<TeamHostEnrollment>, PersistenceError>;
    readonly enroll: (input: {
      readonly enrollment: TeamHostEnrollment;
      readonly challengeDigest: string;
      readonly expiresAtSeconds: number;
    }) => Effect.Effect<"accepted" | "expired" | "conflict", PersistenceError>;
    readonly isActive: (id: TeamHostEnrollmentId) => Effect.Effect<boolean, PersistenceError>;
    readonly remove: (
      id: TeamHostEnrollmentId,
      now: DateTime.Utc,
    ) => Effect.Effect<boolean, PersistenceError>;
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

const sqlError = (operation: string) => (cause: unknown) =>
  new PersistenceSqlError({ operation, cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const current = Effect.gen(function* () {
    const [row] = yield* sql<{ readonly enrollmentJson: string }>`
      SELECT enrollment_json AS "enrollmentJson"
      FROM auth_team_host_enrollments WHERE removed_at IS NULL
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(sqlError("TeamHostEnrollments.current")));
    if (row === undefined) return Option.none();
    return yield* decodeEnrollment(row.enrollmentJson).pipe(
      Effect.asSome,
      Effect.mapError((cause) =>
        PersistenceDecodeError.fromSchemaError("TeamHostEnrollments.current", cause),
      ),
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
            return row === undefined ? ("conflict" as const) : ("accepted" as const);
          }),
        )
        .pipe(Effect.mapError(sqlError("TeamHostEnrollments.enroll")));
    },
  );

  const isActive = Effect.fn("TeamHostEnrollments.isActive")(function* (id: TeamHostEnrollmentId) {
    const rows = yield* sql`
      SELECT 1 FROM auth_team_host_enrollments WHERE enrollment_id = ${id} AND removed_at IS NULL
    `.pipe(Effect.mapError(sqlError("TeamHostEnrollments.isActive")));
    return rows.length === 1;
  });

  const remove = Effect.fn("TeamHostEnrollments.remove")(function* (
    id: TeamHostEnrollmentId,
    now: DateTime.Utc,
  ) {
    const rows = yield* sql`
      UPDATE auth_team_host_enrollments
      SET removed_at = coalesce(removed_at, ${DateTime.formatIso(now)}), enrollment_json = 'null', challenge_digest = ''
      WHERE enrollment_id = ${id} RETURNING enrollment_id
    `.pipe(Effect.mapError(sqlError("TeamHostEnrollments.remove")));
    return rows.length === 1;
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

  return TeamHostEnrollments.of({ current, enroll, isActive, remove, consume, pruneReplay });
});

export const layer = Layer.effect(TeamHostEnrollments, make);
