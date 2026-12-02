import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Statement from "effect/sql/Statement";

import * as RelayDb from "../db.ts";
import * as Database from "./Database.ts";
import * as VaultRecovery from "./VaultRecovery.ts";
import { layerNativeTeamDatabase, layerTestDatabase } from "./testDatabase.ts";

const userId = "00000000-0000-4000-a000-000000000022";
const previousIncarnation = "00000000-0000-4000-a000-000000000023";

const seedRestoredAuthority = Effect.fn("VaultRecoveryFixture.seed")(function* () {
  yield* Database.migrate;
  const { $client: sql } = yield* RelayDb.RelayDb;
  yield* sql`
    INSERT INTO ws_connect_users (user_id, username, role, password_hash)
    VALUES (${userId}, 'historical-admin', 'admin', 'fixture-verifier')
  `;
  yield* sql`
    UPDATE ws_vault_state SET restore_incarnation = ${previousIncarnation}
  `;
  yield* sql`
    INSERT INTO ws_vault_accounts (user_id, admitted_incarnation, recovered_incarnation, auth_epoch)
    VALUES (${userId}, ${previousIncarnation}, ${previousIncarnation}, 12)
  `;
  yield* sql`
    INSERT INTO ws_vault_recovery_receipts (restore_incarnation, evidence_digest, kek_generation, operator_label)
    VALUES (${previousIncarnation}, decode(repeat('00', 32), 'hex'), 0, 'previous-drill'),
      (gen_random_uuid(), decode(repeat('00', 32), 'hex'), 0, 'older-drill')
  `;
  yield* sql`
    INSERT INTO ws_connect_sessions (user_id, token_digest, expires_at)
    VALUES (${userId}, repeat('1', 64), '2100-01-01')
  `;
  yield* sql`
    INSERT INTO ws_connect_invitations
      (user_id, issued_by, purpose, code_digest, expires_at, redeemed_at, ticket_digest, ticket_expires_at)
    VALUES (${userId}, ${userId}, 'reset', repeat('2', 64), '2100-01-01',
      '2026-01-01', repeat('3', 64), '2100-01-01')
  `;
  return sql;
});

const readRestoredAuthority = Effect.fn("VaultRecoveryFixture.read")(function* () {
  const { $client: sql } = yield* RelayDb.RelayDb;
  const [authority] = yield* sql`
    SELECT lifecycle, authority_mode, restore_incarnation, admitted_incarnation, recovered_incarnation,
      active_kek_id, kek_generation::text, auth_epoch::int,
      (SELECT count(*)::int FROM ws_connect_sessions) AS sessions,
      (SELECT count(*)::int FROM ws_connect_invitations) AS invitations,
      (SELECT count(*)::int FROM ws_vault_recovery_receipts) AS receipts
    FROM ws_vault_state CROSS JOIN ws_vault_accounts
  `;
  const events = yield* sql`
    SELECT action, visibility, operator_label, actor_user_id FROM ws_vault_audit_events
  `;
  return { authority, events };
});

const layer =
  process.env.TEAM_HOST_TEST_POSTGRES_PORT === undefined
    ? layerTestDatabase
    : layerNativeTeamDatabase;

it.effect.each([
  { lifecycle: "unprovisioned", mode: "disabled", provisioned: false },
  { lifecycle: "ready", mode: "disabled", provisioned: true },
  { lifecycle: "ready", mode: "exception", provisioned: true },
  { lifecycle: "recovery", mode: "disabled", provisioned: true },
] as const)(
  "commits the recovery fence from $lifecycle/$mode",
  ({ lifecycle, mode, provisioned }) =>
    Effect.gen(function* () {
      const sql = yield* seedRestoredAuthority();
      const keyId = provisioned ? "00000000-0000-4000-a000-000000000024" : null;
      const generation = provisioned ? 1 : 0;
      if (keyId !== null) {
        yield* sql`
          INSERT INTO ws_vault_kek_canaries (kek_id, nonce, ciphertext)
          VALUES (${keyId}, decode(repeat('00', 12), 'hex'), decode(repeat('00', 48), 'hex'))
        `;
      }
      yield* sql`
        UPDATE ws_vault_state SET lifecycle = ${lifecycle}, authority_mode = ${mode},
          active_kek_id = ${keyId}, kek_generation = ${generation}
      `;
      yield* VaultRecovery.fenceRestoredAuthority();
      const { authority, events } = yield* readRestoredAuthority();
      expect(authority).toMatchObject({
        lifecycle: "recovery",
        authority_mode: "disabled",
        active_kek_id: keyId,
        kek_generation: String(generation),
        admitted_incarnation: null,
        recovered_incarnation: null,
        auth_epoch: 13,
        sessions: 0,
        invitations: 0,
        receipts: 0,
      });
      expect(authority?.restore_incarnation).not.toBe(previousIncarnation);
      expect(events).toEqual([
        {
          action: "recovery_fence",
          visibility: "installation",
          operator_label: "ws-connect-backup",
          actor_user_id: null,
        },
      ]);
      expect(yield* sql`SELECT username, enabled FROM ws_connect_users`).toEqual([
        { username: "historical-admin", enabled: true },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("rolls back every authority change when interrupted at the audit insert", () =>
  Effect.gen(function* () {
    yield* seedRestoredAuthority();
    const before = yield* readRestoredAuthority();
    const atAudit = yield* Deferred.make<void>();
    const fence = yield* VaultRecovery.fenceRestoredAuthority().pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        statement.compile()[0].startsWith('insert into "ws_vault_audit_events"')
          ? Deferred.succeed(atAudit, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.succeed(statement),
      ),
      Effect.forkScoped,
    );
    yield* Effect.raceFirst(
      Deferred.await(atAudit),
      Fiber.join(fence).pipe(Effect.andThen(Effect.die("Fence did not reach its audit write."))),
    );
    yield* Fiber.interrupt(fence);
    expect(yield* readRestoredAuthority()).toEqual(before);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
