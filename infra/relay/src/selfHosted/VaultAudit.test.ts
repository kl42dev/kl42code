import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { WsConnectVaultAuditPage } from "@t3tools/contracts/wsConnectVault";

import * as RelayDb from "../db.ts";
import * as Database from "./Database.ts";
import {
  appendInstallationEvent,
  appendItemEvent,
  pruneExpiredVaultAuditEvents,
  readAuditPage,
} from "./VaultAudit.ts";
import { layerNativeTeamDatabase, layerTestDatabase } from "./testDatabase.ts";

const actorUserId = "00000000-0000-4000-8000-000000000001";
const otherUserId = "00000000-0000-4000-8000-000000000002";
const spaceId = "00000000-0000-4000-8000-000000000003";
const teamId = "00000000-0000-4000-8000-000000000004";
const itemId = "00000000-0000-4000-8000-000000000005";
const privateScope = { kind: "private", ownerUserId: actorUserId, spaceId } as const;
const teamScope = { kind: "team", teamId, spaceId } as const;
const installationScope = { kind: "installation" } as const;
const isAuditPage = Schema.is(WsConnectVaultAuditPage);
const isNative = process.env.TEAM_HOST_TEST_POSTGRES_PORT !== undefined;
const fixture = isNative ? layerNativeTeamDatabase : layerTestDatabase;
const test = isNative ? it.live : it.effect;

test("applies audit scope and retention before paging and projects only allowed fields", () =>
  Effect.gen(function* () {
    yield* Database.migrate;
    const db = yield* RelayDb.RelayDb;
    yield* appendItemEvent(privateScope, actorUserId, { action: "create", itemId, version: 1 });
    yield* appendItemEvent(privateScope, actorUserId, { action: "reveal", itemId, version: 1 });
    yield* appendItemEvent(teamScope, otherUserId, { action: "edit", itemId, version: 2 });
    yield* appendInstallationEvent({
      action: "team_recover",
      operatorLabel: "test operator",
      subjectUserId: otherUserId,
      teamId,
    });
    yield* db.$client`UPDATE ws_vault_audit_events SET occurred_at = date_trunc('second', statement_timestamp()) - interval '1 day' + interval '0.123456 seconds' WHERE action = 'reveal'`;
    yield* db.$client`
      INSERT INTO ws_vault_audit_events (visibility, space_id, owner_user_id, actor_user_id, action, item_id, version, occurred_at)
      VALUES
        ('private', ${spaceId}, ${actorUserId}, ${actorUserId}, 'delete', ${itemId}, 1, statement_timestamp() - interval '366 days'),
        ('private', ${spaceId}, ${otherUserId}, ${otherUserId}, 'delete', ${itemId}, 1, statement_timestamp())
    `;
    const first = yield* readAuditPage(privateScope, 1, undefined);
    expect(first.hasMore).toBe(true);
    expect(first.events).toEqual([
      {
        id: "2",
        time: expect.stringMatching(/\.123456Z$/u),
        action: "reveal",
        actorUserId,
        itemId,
        version: 1,
      },
    ]);
    const next = yield* readAuditPage(privateScope, 10, "2");
    expect(next.hasMore).toBe(false);
    expect(next.events.map(({ id }) => id)).toEqual(["1"]);
    expect((yield* readAuditPage(teamScope, 50, undefined)).events).toEqual([
      {
        id: "3",
        time: expect.stringMatching(/\.\d{6}Z$/u),
        action: "edit",
        actorUserId: otherUserId,
        itemId,
        version: 2,
      },
    ]);
    const install = yield* readAuditPage(installationScope, 50, undefined);
    expect(install.events).toEqual([
      {
        id: "4",
        time: expect.stringMatching(/\.\d{6}Z$/u),
        action: "team_recover",
        operatorLabel: "test operator",
        subjectUserId: otherUserId,
      },
    ]);
    expect(isAuditPage({ events: install.events })).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(fixture)));

test("prunes bounded batches past the cutoff without touching legacy audit", () =>
  Effect.gen(function* () {
    yield* Database.migrate;
    const db = yield* RelayDb.RelayDb;
    yield* appendInstallationEvent({ action: "authority_disable", operatorLabel: "test operator" });
    yield* db.$client`
      INSERT INTO ws_vault_audit_events (visibility, operator_label, action, occurred_at)
      SELECT 'installation', 'test operator', 'recovery_fence', statement_timestamp() - interval '366 days'
      FROM generate_series(1, 3)
    `;
    yield* db.$client`
      INSERT INTO ws_connect_audit_events (actor_name, action, target_id, target_type, details, occurred_at)
      VALUES ('fixture', 'account.bootstrap', ${actorUserId}, 'account', '{}', statement_timestamp() - interval '366 days')
    `;
    yield* pruneExpiredVaultAuditEvents(db, { batchRows: 1, maxBatches: 2 });
    expect(
      yield* db.$client`SELECT event_id::text AS id FROM ws_vault_audit_events ORDER BY event_id`,
    ).toEqual([{ id: "1" }, { id: "4" }]);
    yield* pruneExpiredVaultAuditEvents(db);
    expect(yield* db.$client`SELECT event_id::text AS id FROM ws_vault_audit_events`).toEqual([
      { id: "1" },
    ]);
    expect(yield* db.$client`SELECT actor_name FROM ws_connect_audit_events`).toEqual([
      { actor_name: "fixture" },
    ]);
  }).pipe(Effect.scoped, Effect.provide(fixture)));
