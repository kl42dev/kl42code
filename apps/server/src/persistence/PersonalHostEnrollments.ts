import {
  PersonalHostEnrollment,
  type PersonalHostEnrollmentId,
} from "@t3tools/contracts/personalHostAccess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { importRelayPublicKey } from "@t3tools/shared/relayJwt";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { PersistenceDecodeError, PersistenceSqlError } from "./Errors.ts";

type PersistenceError = PersistenceDecodeError | PersistenceSqlError;

export class PersonalHostEnrollments extends Context.Service<
  PersonalHostEnrollments,
  {
    readonly current: Effect.Effect<Option.Option<PersonalHostEnrollment>, PersistenceError>;
    /**
     * Replaces the current enrollment only for the same owner, relay and relay key, and only with a
     * newer relay revision. Its sessions move to the new enrollment.
     */
    readonly enroll: (input: {
      readonly enrollment: PersonalHostEnrollment;
      readonly challengeDigest: string;
      readonly relayRevision: number;
      readonly expiresAtSeconds: number;
    }) => Effect.Effect<"accepted" | "expired" | "conflict", PersistenceError>;
    readonly isActive: (id: PersonalHostEnrollmentId) => Effect.Effect<boolean, PersistenceError>;
    /** False when the id was never enrolled here, or another enrollment has replaced it. */
    readonly remove: (
      id: PersonalHostEnrollmentId,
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
>()("t3/persistence/PersonalHostEnrollments") {}

const enrollmentJson = Schema.fromJsonString(PersonalHostEnrollment);
const encodeEnrollment = Schema.encodeEffect(enrollmentJson);
const decodeEnrollment = Schema.decodeUnknownEffect(enrollmentJson);

const sqlError = (operation: string) => (cause: unknown) =>
  new PersistenceSqlError({ operation, cause });

/** Compares the keys themselves, since equal keys can arrive with other PEM line endings. */
const sameRelayKey = (left: string, right: string) =>
  Effect.all([importRelayPublicKey(left), importRelayPublicKey(right)]).pipe(
    Effect.map(([{ jwk: a }, { jwk: b }]) => a.kty === "OKP" && b.kty === "OKP" && a.x === b.x),
    Effect.orElseSucceed(() => false),
  );

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const current = Effect.gen(function* () {
    const [row] = yield* sql<{ readonly enrollmentJson: string }>`
      SELECT enrollment_json AS "enrollmentJson"
      FROM auth_personal_host_enrollments WHERE removed_at IS NULL
    `.pipe(Effect.mapError(sqlError("PersonalHostEnrollments.current")));
    if (row === undefined) return Option.none();
    return yield* decodeEnrollment(row.enrollmentJson).pipe(
      Effect.asSome,
      Effect.mapError((cause) =>
        PersistenceDecodeError.fromSchemaError("PersonalHostEnrollments.current", cause),
      ),
    );
  });

  const retire = (id: PersonalHostEnrollmentId, now: DateTime.Utc) => sql`
    UPDATE auth_personal_host_enrollments
    SET removed_at = coalesce(removed_at, ${DateTime.formatIso(now)}),
      enrollment_json = 'null', challenge_digest = ''
    WHERE enrollment_id = ${id} AND NOT EXISTS (
      SELECT 1 FROM auth_personal_host_enrollments AS current
      WHERE current.removed_at IS NULL AND current.enrollment_id <> ${id}
    ) RETURNING enrollment_id
  `;

  const enroll: PersonalHostEnrollments["Service"]["enroll"] = Effect.fn(
    "PersonalHostEnrollments.enroll",
  )(function* ({ enrollment, challengeDigest, relayRevision, expiresAtSeconds }) {
    const encoded = yield* encodeEnrollment(enrollment).pipe(
      Effect.mapError((cause) =>
        PersistenceDecodeError.fromSchemaError("PersonalHostEnrollments.enroll", cause),
      ),
    );
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          if (now.epochMilliseconds >= expiresAtSeconds * 1_000) return "expired" as const;
          const [known] = yield* sql<{ readonly repeated: number }>`
            SELECT removed_at IS NULL AND enrollment_json = ${encoded}
              AND challenge_digest = ${challengeDigest} AS repeated
            FROM auth_personal_host_enrollments WHERE enrollment_id = ${enrollment.enrollmentId}
          `;
          if (known) return known.repeated === 1 ? ("accepted" as const) : ("conflict" as const);
          const previous = yield* current;
          if (Option.isSome(previous)) {
            const { enrollmentId, ownerAccountId, relayIssuer, relaySigningPublicKey } =
              previous.value;
            const newer = yield* sql`
              SELECT 1 FROM auth_personal_host_enrollments
              WHERE enrollment_id = ${enrollmentId} AND relay_revision < ${relayRevision}
            `;
            if (
              newer.length === 0 ||
              ownerAccountId !== enrollment.ownerAccountId ||
              relayIssuer !== enrollment.relayIssuer ||
              !(yield* sameRelayKey(relaySigningPublicKey, enrollment.relaySigningPublicKey))
            ) {
              return "conflict" as const;
            }
            yield* retire(enrollmentId, now);
            yield* sql`
              UPDATE auth_sessions SET personal_enrollment_id = ${enrollment.enrollmentId}
              WHERE personal_enrollment_id = ${enrollmentId}
            `;
          }
          yield* sql`
            INSERT INTO auth_personal_host_enrollments
              (enrollment_id, enrollment_json, challenge_digest, relay_revision)
            VALUES (${enrollment.enrollmentId}, ${encoded}, ${challengeDigest}, ${relayRevision})
          `;
          return "accepted" as const;
        }),
      )
      .pipe(Effect.mapError(sqlError("PersonalHostEnrollments.enroll")));
  });

  const isActive = Effect.fn("PersonalHostEnrollments.isActive")(function* (
    id: PersonalHostEnrollmentId,
  ) {
    const rows = yield* sql`
      SELECT 1 FROM auth_personal_host_enrollments
      WHERE enrollment_id = ${id} AND removed_at IS NULL
    `.pipe(Effect.mapError(sqlError("PersonalHostEnrollments.isActive")));
    return rows.length === 1;
  });

  const remove = Effect.fn("PersonalHostEnrollments.remove")(function* (
    id: PersonalHostEnrollmentId,
    now: DateTime.Utc,
  ) {
    const rows = yield* retire(id, now).pipe(
      Effect.mapError(sqlError("PersonalHostEnrollments.remove")),
    );
    return rows.length === 1;
  });

  const consume: PersonalHostEnrollments["Service"]["consume"] = Effect.fn(
    "PersonalHostEnrollments.consume",
  )(function* ({ kind, namespace, jti, expiresAt }) {
    const rows = yield* sql`
      INSERT INTO auth_personal_host_replay_uses (kind, namespace, jti, expires_at)
      VALUES (${kind}, ${namespace}, ${jti}, ${DateTime.formatIso(expiresAt)})
      ON CONFLICT DO NOTHING RETURNING jti
    `.pipe(Effect.mapError(sqlError("PersonalHostEnrollments.consume")));
    return rows.length === 1;
  });

  const pruneReplay = Effect.fn("PersonalHostEnrollments.pruneReplay")(function* (
    before: DateTime.Utc,
  ) {
    yield* sql`
      DELETE FROM auth_personal_host_replay_uses WHERE expires_at < ${DateTime.formatIso(before)}
    `.pipe(Effect.mapError(sqlError("PersonalHostEnrollments.pruneReplay")));
  });

  return PersonalHostEnrollments.of({
    current: current.pipe(NodeSqliteClient.readOnly),
    enroll,
    isActive,
    remove,
    consume,
    pruneReplay,
  });
});

export const layer = Layer.effect(PersonalHostEnrollments, make);
