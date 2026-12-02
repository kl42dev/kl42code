// @effect-diagnostics-next-line nodeBuiltinImport:off -- Independent envelope fixtures use Node AEAD.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Statement from "effect/sql/Statement";

import * as RelayDb from "../db.ts";
import * as Database from "./Database.ts";
import * as VaultRecovery from "./VaultRecovery.ts";
import * as VaultState from "./VaultState.ts";
import { openVaultItem, sealVaultItem, sealVaultCanary } from "./vaultCrypto.ts";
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

const memberId = "00000000-0000-4000-a000-000000000025";
const teamId = "00000000-0000-4000-a000-000000000026";
const spaceId = "00000000-0000-4000-a000-000000000027";
const itemId = "00000000-0000-4000-a000-000000000028";
const keyId = "00000000-0000-4000-a000-000000000029";
const historicalKeyId = "00000000-0000-4000-a000-000000000030";
const omittedId = "00000000-0000-4000-a000-000000000031";
const futureClosureId = "00000000-0000-4000-a000-000000000032";
const retained = { spaceId, itemId, version: 2 };
const adminEntry = { userId, role: "admin" } as const;
const memberEntry = { userId: memberId, role: "member" } as const;

const planFixture = {
  version: 1,
  restoreIncarnation: previousIncarnation,
  accounts: [adminEntry, memberEntry],
  closedAccounts: [],
  teams: [{ teamId, archived: false, members: [adminEntry, memberEntry] }],
  retainItems: [retained],
} satisfies VaultRecovery.VaultReconcilePlanV1;

const observationFixture = {
  restoreIncarnation: previousIncarnation,
  accounts: [
    {
      ...adminEntry,
      enabled: true,
      state: "active",
      recoveredIncarnation: previousIncarnation,
      admittedIncarnation: null,
    },
    {
      ...memberEntry,
      enabled: true,
      state: "active",
      recoveredIncarnation: previousIncarnation,
      admittedIncarnation: null,
    },
  ],
  teams: [{ teamId, archived: false, members: [adminEntry] }],
  items: [retained],
} satisfies VaultRecovery.ReconcileObservation;

describe("reconcile decision", () => {
  it.each([
    { name: "accepts the exact active roster and revision", expected: undefined },
    { name: "wrong restore", plan: { restoreIncarnation: itemId }, expected: "wrong_incarnation" },
    {
      name: "account repeated",
      plan: { accounts: [adminEntry, adminEntry] },
      expected: "duplicate",
    },
    {
      name: "closure repeated",
      plan: { closedAccounts: [memberId, memberId] },
      expected: "duplicate",
    },
    {
      name: "team repeated",
      plan: { teams: [...planFixture.teams, ...planFixture.teams] },
      expected: "duplicate",
    },
    {
      name: "member repeated",
      plan: { teams: [{ teamId, archived: false, members: [adminEntry, adminEntry] }] },
      expected: "duplicate",
    },
    {
      name: "item repeated across spaces",
      plan: { retainItems: [retained, { ...retained, spaceId: teamId }] },
      expected: "duplicate",
    },
    {
      name: "conflicting closure",
      plan: { closedAccounts: [memberId] },
      expected: "conflicting_closure",
    },
    { name: "unknown closure", plan: { closedAccounts: [omittedId] }, expected: "unknown_account" },
    {
      name: "unknown retained account",
      plan: { accounts: [adminEntry, { ...memberEntry, userId: omittedId }] },
      expected: "unknown_account",
    },
    {
      name: "pending retained account",
      user: { state: "pending" },
      expected: "unverified_account",
    },
    { name: "closed retained account", user: { state: "closed" }, expected: "unverified_account" },
    { name: "disabled retained account", user: { enabled: false }, expected: "unverified_account" },
    {
      name: "unrecovered account",
      user: { recoveredIncarnation: null },
      expected: "unverified_account",
    },
    {
      name: "prior owner verification",
      user: { recoveredIncarnation: itemId },
      expected: "unverified_account",
    },
    {
      name: "omitted last installation admin",
      plan: { accounts: [memberEntry] },
      expected: "last_installation_admin",
    },
    { name: "unstated team", plan: { teams: [] }, expected: "team_inventory" },
    {
      name: "unknown team",
      plan: { teams: [{ teamId: omittedId, archived: true, members: [] }] },
      expected: "team_inventory",
    },
    {
      name: "unknown roster account",
      plan: {
        teams: [{ teamId, archived: true, members: [{ ...memberEntry, userId: omittedId }] }],
      },
      expected: "invalid_team_member",
    },
    {
      name: "closed roster account",
      user: { state: "closed" },
      plan: { accounts: [adminEntry] },
      expected: "invalid_team_member",
    },
    {
      name: "new disabled member",
      plan: { accounts: [adminEntry] },
      expected: "invalid_team_member",
    },
    {
      name: "last Team admin omitted from eligible roster",
      plan: {
        accounts: [adminEntry],
        teams: [{ teamId, archived: false, members: [{ ...memberEntry, role: "admin" }] }],
      },
      observation: {
        teams: [{ teamId, archived: false, members: [{ ...memberEntry, role: "admin" }] }],
      },
      expected: "last_team_admin",
    },
    {
      name: "wrong item scope",
      plan: { retainItems: [{ ...retained, spaceId: teamId }] },
      expected: "item_revision",
    },
    {
      name: "wrong item revision",
      plan: { retainItems: [{ ...retained, version: 1 }] },
      expected: "item_revision",
    },
    {
      name: "unknown item",
      plan: { retainItems: [{ ...retained, itemId: omittedId }] },
      expected: "item_revision",
    },
  ] satisfies ReadonlyArray<{
    name: string;
    plan?: Partial<VaultRecovery.VaultReconcilePlanV1>;
    user?: Partial<VaultRecovery.ReconcileObservation["accounts"][number]>;
    observation?: Partial<VaultRecovery.ReconcileObservation>;
    expected: string | undefined;
  }>)("$name", (row) => {
    const { plan, user, observation, expected } = row as {
      plan?: Partial<VaultRecovery.VaultReconcilePlanV1>;
      user?: Partial<VaultRecovery.ReconcileObservation["accounts"][number]>;
      observation?: Partial<VaultRecovery.ReconcileObservation>;
      expected: string | undefined;
    };
    const decision = VaultRecovery.validateReconcilePlan(
      { ...planFixture, ...plan },
      {
        ...observationFixture,
        accounts: [
          observationFixture.accounts[0]!,
          { ...observationFixture.accounts[1]!, ...user },
        ],
        ...observation,
      },
    );
    expect(decision).toEqual(
      expected === undefined
        ? {
            ok: true,
            changes: {
              closeAccounts: [],
              disableAccounts: [],
              accountRoles: [],
              accountAuthority: [],
              teams: [{ teamId, archived: null, putMembers: [memberEntry], removeMembers: [] }],
              purgeItems: [],
            },
          }
        : { ok: false, reason: expected },
    );
  });

  it("plans only the exact closure, disable, role, archive, roster and purge changes", () => {
    const discarded = { ...retained, itemId: omittedId };
    expect(
      VaultRecovery.validateReconcilePlan(
        {
          ...planFixture,
          accounts: [{ ...memberEntry, role: "admin" }],
          closedAccounts: [userId, futureClosureId],
          teams: [{ teamId, archived: true, members: [memberEntry] }],
        },
        {
          ...observationFixture,
          accounts: [
            {
              ...observationFixture.accounts[0]!,
              state: "closed",
              enabled: false,
              recoveredIncarnation: null,
            },
            { ...observationFixture.accounts[1]!, admittedIncarnation: previousIncarnation },
            { ...observationFixture.accounts[1]!, userId: omittedId },
            {
              ...observationFixture.accounts[1]!,
              userId: futureClosureId,
              enabled: false,
              state: "pending",
              recoveredIncarnation: null,
            },
          ],
          teams: [
            {
              teamId,
              archived: false,
              members: [adminEntry, { userId: omittedId, role: "member" }],
            },
          ],
          items: [retained, discarded],
        },
      ),
    ).toEqual({
      ok: true,
      changes: {
        closeAccounts: [futureClosureId],
        disableAccounts: [omittedId],
        accountRoles: [{ userId: memberId, role: "admin" }],
        accountAuthority: [
          { userId: memberId, recoveredIncarnation: previousIncarnation },
          { userId: omittedId, recoveredIncarnation: null },
          { userId: futureClosureId, recoveredIncarnation: null },
        ],
        teams: [
          { teamId, archived: true, putMembers: [memberEntry], removeMembers: [userId, omittedId] },
        ],
        purgeItems: [omittedId],
      },
    });
  });
});

describe("recovery exit decision", () => {
  const ringKey = NodeCrypto.createSecretKey(Buffer.alloc(32, 1));
  const historicalKey = NodeCrypto.createSecretKey(Buffer.alloc(32, 2));
  const state = {
    lifecycle: "recovery",
    authorityMode: "disabled",
    restoreIncarnation: previousIncarnation,
    kekGeneration: 2n,
    activeKekId: keyId,
    revision: "100",
  } as const;
  const receipt = {
    restoreIncarnation: previousIncarnation,
    kekGeneration: 2n,
    evidenceDigest: new Uint8Array(32),
    operatorLabel: "fixture-operator",
    revision: "101",
  };
  const canaries = [
    sealVaultCanary(keyId, ringKey),
    sealVaultCanary(historicalKeyId, historicalKey),
  ];
  const ring = {
    generation: 2n,
    activeKeyId: keyId,
    keys: new Map([
      [keyId, ringKey],
      [historicalKeyId, historicalKey],
    ]),
  };
  const fixture = { state, receipt, canaries, ring, hasItems: true };
  const keyless = {
    state: { ...state, kekGeneration: 0n, activeKekId: null },
    receipt: { ...receipt, kekGeneration: 0n },
    canaries: [],
    ring: undefined,
    hasItems: false,
  } as const;

  it.each([
    {
      name: "keyed with both canaries",
      input: fixture,
      expected: { ok: true, lifecycle: "ready" },
    },
    { name: "keyless empty", input: keyless, expected: { ok: true, lifecycle: "unprovisioned" } },
    {
      name: "already ready",
      input: { ...fixture, state: { ...state, lifecycle: "ready" } },
      expected: { ok: false, reason: "not_recovering" },
    },
    {
      name: "unsupported authority",
      input: { ...fixture, state: { ...state, authorityMode: "exception" } },
      expected: { ok: false, reason: "not_recovering" },
    },
    {
      name: "missing receipt",
      input: { ...fixture, receipt: undefined },
      expected: { ok: false, reason: "receipt_missing" },
    },
    {
      name: "wrong receipt incarnation",
      input: { ...fixture, receipt: { ...receipt, restoreIncarnation: keyId } },
      expected: { ok: false, reason: "receipt_missing" },
    },
    {
      name: "wrong receipt generation",
      input: { ...fixture, receipt: { ...receipt, kekGeneration: 1n } },
      expected: { ok: false, reason: "receipt_missing" },
    },
    {
      name: "state replaced during scan",
      input: { ...fixture, previous: { state: { ...state, revision: "99" }, receipt } },
      expected: { ok: false, reason: "proof_changed" },
    },
    {
      name: "receipt replaced during scan",
      input: { ...fixture, previous: { state, receipt: { ...receipt, revision: "99" } } },
      expected: { ok: false, reason: "proof_changed" },
    },
    {
      name: "receipt digest changed in the same transaction",
      input: {
        ...fixture,
        previous: { state, receipt: { ...receipt, evidenceDigest: new Uint8Array(32).fill(1) } },
      },
      expected: { ok: false, reason: "proof_changed" },
    },
    {
      name: "keyless with residual items",
      input: { ...keyless, hasItems: true },
      expected: { ok: false, reason: "not_empty" },
    },
    {
      name: "keyless with residual canaries",
      input: { ...keyless, canaries },
      expected: { ok: false, reason: "not_empty" },
    },
    {
      name: "missing ring",
      input: { ...fixture, ring: undefined },
      expected: { ok: false, reason: "ring_mismatch" },
    },
    {
      name: "wrong generation",
      input: { ...fixture, ring: { ...ring, generation: 1n } },
      expected: { ok: false, reason: "ring_mismatch" },
    },
    {
      name: "wrong active key",
      input: { ...fixture, ring: { ...ring, activeKeyId: historicalKeyId } },
      expected: { ok: false, reason: "ring_mismatch" },
    },
    {
      name: "missing historical canary",
      input: { ...fixture, canaries: [canaries[0]!] },
      expected: { ok: false, reason: "canary_mismatch" },
    },
    {
      name: "duplicate canary in place of historical one",
      input: { ...fixture, canaries: [canaries[0]!, canaries[0]!] },
      expected: { ok: false, reason: "canary_mismatch" },
    },
    {
      name: "incorrect historical key material",
      input: {
        ...fixture,
        ring: {
          ...ring,
          keys: new Map([
            [keyId, ringKey],
            [historicalKeyId, ringKey],
          ]),
        },
      },
      expected: { ok: false, reason: "canary_mismatch" },
    },
  ] satisfies ReadonlyArray<{
    name: string;
    input: Parameters<typeof VaultState.decideRecoveryExit>[0];
    expected: ReturnType<typeof VaultState.decideRecoveryExit>;
  }>)("$name", ({ input, expected }) => {
    expect(VaultState.decideRecoveryExit(input)).toEqual(expected);
  });
});

const itemCoordinates = { ...retained, kekId: keyId, fieldCount: 1 };
const metadataFixture = {
  title: "Test metadata",
  tags: ["fixture"],
  fields: [{ id: "f_1", label: "Test field", type: "password" }],
} as const;
const valueFixture = [{ id: "f_1", value: "  synthetic value\n " }];

function independentItem(
  key: NodeCrypto.KeyObject,
  metadata = JSON.stringify(metadataFixture),
  values = JSON.stringify(valueFixture),
) {
  const dek = NodeCrypto.createSecretKey(Buffer.alloc(32, 13));
  function seal(
    secretKey: NodeCrypto.KeyObject,
    plain: Buffer,
    aad: ReadonlyArray<string | number>,
    nonceByte: number,
  ) {
    const nonce = Buffer.alloc(12, nonceByte);
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", secretKey, nonce);
    cipher.setAAD(Buffer.from(JSON.stringify(aad), "utf8"));
    return {
      nonce,
      bytes: Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]),
    };
  }
  const scope = [itemCoordinates.spaceId, itemCoordinates.itemId, itemCoordinates.version] as const;
  const wrap = seal(key, dek.export(), ["t3-vault-dek/v1", ...scope, keyId], 1);
  const meta = seal(
    dek,
    metadata === "INVALID_UTF8" ? Buffer.from([255]) : Buffer.from(metadata),
    ["t3-vault/v1", ...scope, "meta"],
    2,
  );
  const value = seal(dek, Buffer.from(values), ["t3-vault/v1", ...scope, "value"], 3);
  return {
    ...itemCoordinates,
    dekNonce: wrap.nonce,
    wrappedDek: wrap.bytes,
    metaNonce: meta.nonce,
    metaCiphertext: meta.bytes,
    valueNonce: value.nonce,
    valueCiphertext: value.bytes,
  };
}

function badTag(bytes: Uint8Array) {
  const corrupt = Buffer.from(bytes);
  corrupt[corrupt.length - 1] = corrupt[corrupt.length - 1]! ^ 1;
  return corrupt;
}

describe("authenticated item envelope decision", () => {
  const key = NodeCrypto.createSecretKey(Buffer.alloc(32, 14));
  const envelope = independentItem(key);
  const fields = metadataFixture.fields;
  it.each([
    { name: "valid full envelope", envelope, mode: "full", expected: undefined },
    {
      name: "metadata never opens bad value",
      envelope: { ...envelope, valueCiphertext: badTag(envelope.valueCiphertext) },
      mode: "metadata",
      expected: undefined,
    },
    {
      name: "wrong space",
      envelope: { ...envelope, spaceId: itemId },
      mode: "full",
      expected: "dek_authentication",
    },
    {
      name: "wrong item",
      envelope: { ...envelope, itemId: spaceId },
      mode: "full",
      expected: "dek_authentication",
    },
    {
      name: "wrong revision",
      envelope: { ...envelope, version: 3 },
      mode: "full",
      expected: "dek_authentication",
    },
    {
      name: "wrong KEK identity",
      envelope: { ...envelope, kekId: historicalKeyId },
      mode: "full",
      expected: "dek_authentication",
    },
    {
      name: "noncanonical row identity",
      envelope: { ...envelope, spaceId: "uppercase" },
      mode: "full",
      expected: "row_format",
    },
    {
      name: "bad wrap bound",
      envelope: { ...envelope, wrappedDek: Buffer.alloc(49) },
      mode: "full",
      expected: "row_format",
    },
    {
      name: "bad metadata bound",
      envelope: { ...envelope, metaCiphertext: Buffer.alloc(8209) },
      mode: "full",
      expected: "row_format",
    },
    {
      name: "bad value bound",
      envelope: { ...envelope, valueCiphertext: Buffer.alloc(131089) },
      mode: "full",
      expected: "row_format",
    },
    {
      name: "bad metadata tag",
      envelope: { ...envelope, metaCiphertext: badTag(envelope.metaCiphertext) },
      mode: "full",
      expected: "metadata_authentication",
    },
    {
      name: "bad value tag",
      envelope: { ...envelope, valueCiphertext: badTag(envelope.valueCiphertext) },
      mode: "full",
      expected: "value_authentication",
    },
    {
      name: "invalid UTF-8 metadata",
      envelope: independentItem(key, "INVALID_UTF8"),
      mode: "full",
      expected: "metadata_format",
    },
    {
      name: "duplicate metadata member",
      envelope: independentItem(key, '{"title":"x","titl\\u0065":"y","tags":[],"fields":[]}'),
      mode: "full",
      expected: "metadata_format",
    },
    {
      name: "unknown metadata member",
      envelope: independentItem(key, JSON.stringify({ ...metadataFixture, value: "" })),
      mode: "full",
      expected: "metadata_format",
    },
    {
      name: "oversized multibyte title",
      envelope: independentItem(key, JSON.stringify({ ...metadataFixture, title: "é".repeat(65) })),
      mode: "full",
      expected: "metadata_format",
    },
    {
      name: "noncanonical field id",
      envelope: independentItem(
        key,
        JSON.stringify({ ...metadataFixture, fields: [{ ...fields[0], id: "f_01" }] }),
      ),
      mode: "full",
      expected: "metadata_format",
    },
    {
      name: "duplicate field ids",
      envelope: {
        ...independentItem(
          key,
          JSON.stringify({ ...metadataFixture, fields: [...fields, ...fields] }),
        ),
        fieldCount: 2,
      },
      mode: "full",
      expected: "metadata_format",
    },
    {
      name: "row count differs from metadata",
      envelope: { ...envelope, fieldCount: 2 },
      mode: "full",
      expected: "metadata_format",
    },
    {
      name: "value count differs from metadata",
      envelope: independentItem(key, undefined, "[]"),
      mode: "full",
      expected: "value_format",
    },
    {
      name: "value id differs from metadata",
      envelope: independentItem(key, undefined, '[{"id":"f_2","value":""}]'),
      mode: "full",
      expected: "value_format",
    },
    {
      name: "value ordering differs from metadata",
      envelope: {
        ...independentItem(
          key,
          JSON.stringify({ ...metadataFixture, fields: [...fields, { ...fields[0], id: "f_2" }] }),
          '[{"id":"f_2","value":""},{"id":"f_1","value":""}]',
        ),
        fieldCount: 2,
      },
      mode: "full",
      expected: "value_format",
    },
    {
      name: "duplicate value property",
      envelope: independentItem(key, undefined, '[{"id":"f_1","value":"","value":""}]'),
      mode: "full",
      expected: "value_format",
    },
    {
      name: "unknown value property",
      envelope: independentItem(key, undefined, '[{"id":"f_1","value":"","extra":0}]'),
      mode: "full",
      expected: "value_format",
    },
    {
      name: "oversized value",
      envelope: independentItem(
        key,
        undefined,
        JSON.stringify([{ id: "f_1", value: "é".repeat(2049) }]),
      ),
      mode: "full",
      expected: "value_format",
    },
  ] as const)("$name", ({ envelope, mode, expected }) => {
    const decision = openVaultItem(envelope, key, mode);
    if (expected !== undefined) {
      expect(decision).toEqual({ ok: false, reason: expected });
    } else {
      expect(decision.ok && decision.metadata.title === metadataFixture.title).toBe(true);
      expect(
        decision.ok &&
          (decision.mode === "metadata" || decision.values[0]?.value === valueFixture[0]?.value),
      ).toBe(true);
      expect(decision.ok && decision.mode).toBe(mode);
    }
  });

  it("seals new versions with fresh wraps and payload nonces", () => {
    const first = sealVaultItem(itemCoordinates, key, metadataFixture, valueFixture);
    const second = sealVaultItem(itemCoordinates, key, metadataFixture, valueFixture);
    if (!first.ok || !second.ok) throw new Error("Could not seal fixture.");
    expect(first.envelope.wrappedDek.byteLength).toBe(48);
    expect(
      new Set(
        [
          first.envelope.dekNonce,
          first.envelope.metaNonce,
          first.envelope.valueNonce,
          second.envelope.dekNonce,
          second.envelope.metaNonce,
          second.envelope.valueNonce,
        ].map((nonce) => Buffer.from(nonce).toString("hex")),
      ).size,
    ).toBe(6);
    expect(openVaultItem(first.envelope, key, "full").ok).toBe(true);
  });
});
