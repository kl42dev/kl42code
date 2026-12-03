// @effect-diagnostics nodeBuiltinImport:off -- Native CLI fixtures use local processes and generate their own keys.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeURL from "node:url";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  WS_CONNECT_AUTH_PATHS,
  WS_CONNECT_CAPABILITIES_PATH,
  WsConnectAuthResponse,
} from "@t3tools/contracts/wsConnectAuth";
import { WS_CONNECT_VAULT_PATHS } from "@t3tools/contracts/wsConnectVault";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Statement from "effect/sql/Statement";

import * as RelayDb from "../db.ts";
import * as Database from "./Database.ts";
import * as LocalAuth from "./LocalAuth.ts";
import { encodeVaultRing } from "./vaultKeyFiles.ts";
import * as VaultKeyring from "./VaultKeyring.ts";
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

describe("Vault mode transition", () => {
  const ready = {
    lifecycle: "ready",
    authorityMode: "disabled",
    restoreIncarnation: previousIncarnation,
    kekGeneration: 1n,
    activeKekId: keyId,
  } as const;
  const enabled = { ...ready, authorityMode: "exception" } as const;
  const ring = {
    generation: 1n,
    activeKeyId: keyId,
    keys: new Map([[keyId, NodeCrypto.createSecretKey(Buffer.alloc(32, 1))]]),
  };
  const currentReceipt = { kekGeneration: 1n };
  const enable = { command: "enable", state: ready, ring, currentReceipt: undefined } as const;
  const disable = { ...enable, command: "disable", state: enabled } as const;
  const enabledChange = {
    kind: "change",
    mode: "exception",
    revokeCredentials: "sessions_and_resets",
    audit: "authority_enable",
  };
  it.each([
    ["first enable", enable, enabledChange],
    ["enable after reconciled exit", { ...enable, currentReceipt }, enabledChange],
    [
      "disable",
      disable,
      {
        kind: "change",
        mode: "disabled",
        revokeCredentials: "sessions_and_resets",
        audit: "authority_disable",
      },
    ],
    [
      "recovering before wrong mode, key or receipt",
      { ...disable, state: { ...ready, lifecycle: "recovery" }, ring: undefined },
      { kind: "refuse", reason: "not_ready" },
    ],
    [
      "unprovisioned",
      { ...enable, state: { ...ready, lifecycle: "unprovisioned" } },
      { kind: "refuse", reason: "not_ready" },
    ],
    [
      "already enabled before missing key",
      { ...enable, state: enabled, ring: undefined },
      { kind: "refuse", reason: "wrong_mode" },
    ],
    ["already disabled", { ...disable, state: ready }, { kind: "refuse", reason: "wrong_mode" }],
    ["missing key", { ...enable, ring: undefined }, { kind: "refuse", reason: "ring_mismatch" }],
    [
      "wrong key before stale receipt",
      {
        ...disable,
        ring: { ...ring, generation: 2n },
        currentReceipt: { ...currentReceipt, kekGeneration: 2n },
      },
      { kind: "refuse", reason: "ring_mismatch" },
    ],
    [
      "previous generation",
      { ...disable, currentReceipt: { ...currentReceipt, kekGeneration: 0n } },
      { kind: "refuse", reason: "invalid_receipt" },
    ],
  ] as const)("%s", (_name, input, expected) => {
    expect(VaultState.decideVaultModeTransition(input)).toEqual(expected);
  });
});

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
  coordinates = itemCoordinates,
  [wrapNonceByte, metadataNonceByte, valueNonceByte]: readonly [number, number, number] = [1, 2, 3],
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
  const { spaceId, itemId, version, kekId } = coordinates;
  const scope = [spaceId, itemId, version] as const;
  const wrap = seal(key, dek.export(), ["t3-vault-dek/v1", ...scope, kekId], wrapNonceByte);
  const meta = seal(
    dek,
    metadata === "INVALID_UTF8" ? Buffer.from([255]) : Buffer.from(metadata),
    ["t3-vault/v1", ...scope, "meta"],
    metadataNonceByte,
  );
  const value = seal(dek, Buffer.from(values), ["t3-vault/v1", ...scope, "value"], valueNonceByte);
  return {
    ...coordinates,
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
  const {
    valueNonce: _valueNonce,
    valueCiphertext: _valueCiphertext,
    ...metadataEnvelope
  } = envelope;
  const fields = metadataFixture.fields;
  it.each([
    {
      name: "reused metadata and value nonce",
      envelope: independentItem(key, undefined, undefined, itemCoordinates, [1, 2, 2]),
      mode: "full",
      expected: "row_format",
    },
    {
      name: "reused wrap and metadata nonce",
      envelope: independentItem(key, undefined, undefined, itemCoordinates, [1, 1, 3]),
      mode: "full",
      expected: "row_format",
    },
    {
      name: "reused wrap and value nonce",
      envelope: independentItem(key, undefined, undefined, itemCoordinates, [1, 2, 1]),
      mode: "full",
      expected: "row_format",
    },
    { name: "valid full envelope", envelope, mode: "full", expected: undefined },
    {
      name: "metadata without value columns",
      envelope: metadataEnvelope,
      mode: "metadata",
      expected: undefined,
    },
    {
      name: "full open requires value columns",
      envelope: metadataEnvelope,
      mode: "full",
      expected: "row_format",
    },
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
      expect(decision.ok ? { ok: true } : decision).toEqual({ ok: false, reason: expected });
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

const operatorLabel = "fixture-operator";
const recoveryTarget = { database: "isolated_fixture", role: "fixture_owner" };

// This substitutes only the PostgreSQL catalog proof. Database.test.ts exercises the real login.
const asQuarantine = <A, E, R>(effect: Effect.Effect<A, E, R>, transform?: Statement.Transformer) =>
  Effect.gen(function* () {
    const { $client: sql } = yield* RelayDb.RelayDb;
    return yield* effect.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement, ...args) => {
        if (statement.compile()[0].trim() === Database.quarantineProofSql.trim()) {
          return Effect.succeed(sql`
            SELECT ${recoveryTarget.database}::text AS database, ${recoveryTarget.role}::text AS role,
              true AS "maintenanceOwner", false AS "ownsOtherDatabase",
              false AS "publicConnect", false AS "otherLoginConnect",
              false AS "otherConnections", false AS empty
          `);
        }
        return transform?.(statement, ...args) ?? Effect.succeed(statement);
      }),
    );
  });

const newPassword = Redacted.make("test separately verified recovery passphrase");
const noLongerUsedPassword = Redacted.make("test offline reset replacement passphrase");
const recoveryOptions = { target: recoveryTarget, operatorLabel };
const alternateSpaceId = "00000000-0000-4000-a000-000000000033";
const archiveTeamId = "00000000-0000-4000-a000-000000000034";
const discardedItemId = "00000000-0000-4000-a000-000000000035";
const closingSpaceId = "00000000-0000-4000-a000-000000000036";
const closingItemId = "00000000-0000-4000-a000-000000000037";

const restore = Effect.fn("VaultRecoveryFixture.restore")(function* (keyed = false) {
  const sql = yield* seedRestoredAuthority();
  yield* sql`
    INSERT INTO ws_connect_users (user_id, username, role, password_hash, state, enabled)
    VALUES (${memberId}, 'verified-member', 'member', 'fixture-verifier', 'active', true),
      (${omittedId}, 'omitted-member', 'member', 'fixture-verifier', 'active', true),
      (${futureClosureId}, 'pending-member', 'member', NULL, 'pending', false)
  `;
  const [legacyTeam] = yield* sql<{
    id: string;
  }>`SELECT id FROM ws_connect_teams WHERE legacy_default`;
  if (!legacyTeam) return yield* Effect.die("Missing fixture Team.");
  yield* sql`
    INSERT INTO ws_connect_team_members (team_id, user_id, role)
    VALUES (${legacyTeam.id}, ${userId}, 'admin'), (${legacyTeam.id}, ${omittedId}, 'member')
  `;
  yield* sql`
    INSERT INTO ws_connect_teams (id, name, archived_at)
    VALUES (${archiveTeamId}, 'Archive fixture', statement_timestamp())
  `;
  yield* VaultRecovery.fenceRestoredAuthority();
  const [state] = yield* sql<{
    restore_incarnation: string;
  }>`SELECT restore_incarnation FROM ws_vault_state`;
  if (!state) return yield* Effect.die("Missing fixture state.");
  const incarnation = state.restore_incarnation;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const planFile = path.join(directory, "plan.json");
  const ringFile = path.join(directory, "ring.json");
  const key = NodeCrypto.createSecretKey(Buffer.alloc(32, 7));
  const historicalKey = NodeCrypto.createSecretKey(Buffer.alloc(32, 8));

  if (keyed) {
    for (const canary of [
      sealVaultCanary(keyId, key),
      sealVaultCanary(historicalKeyId, historicalKey),
    ]) {
      yield* sql`INSERT INTO ws_vault_kek_canaries (kek_id, nonce, ciphertext)
        VALUES (${canary.keyId}, ${canary.nonce}, ${canary.ciphertext})`;
    }
    yield* sql`UPDATE ws_vault_state SET kek_generation = 2, active_kek_id = ${keyId}`;
    yield* fs.writeFile(
      ringFile,
      encodeVaultRing({
        generation: 2n,
        activeKeyId: keyId,
        keys: new Map([
          [keyId, key],
          [historicalKeyId, historicalKey],
        ]),
      }),
      { mode: 0o600 },
    );
    yield* sql`INSERT INTO ws_vault_spaces (space_id, kind, owner_user_id)
      VALUES (${spaceId}, 'private', ${userId}), (${alternateSpaceId}, 'private', ${omittedId})`;
  }

  const insertItem = Effect.fn("VaultRecoveryFixture.insertItem")(function* (
    envelope: ReturnType<typeof independentItem>,
  ) {
    yield* sql`INSERT INTO ws_vault_item_ids (item_id) VALUES (${envelope.itemId})`;
    yield* sql`
      INSERT INTO ws_vault_items (item_id, space_id, version, kind, field_count, next_field_ordinal,
        kek_id, dek_nonce, wrapped_dek, meta_nonce, meta_ciphertext, value_nonce, value_ciphertext)
      VALUES (${envelope.itemId}, ${envelope.spaceId}, ${envelope.version}, 'password',
        ${envelope.fieldCount}, 5, ${envelope.kekId}, ${envelope.dekNonce}, ${envelope.wrappedDek},
        ${envelope.metaNonce}, ${envelope.metaCiphertext}, ${envelope.valueNonce}, ${envelope.valueCiphertext})
    `;
  });

  const defaultPlan: VaultRecovery.VaultReconcilePlanV1 = {
    version: 1,
    restoreIncarnation: incarnation,
    accounts: [adminEntry, memberEntry],
    closedAccounts: [futureClosureId],
    teams: [
      { teamId: legacyTeam.id, archived: false, members: [adminEntry, memberEntry] },
      { teamId: archiveTeamId, archived: true, members: [] },
    ],
    retainItems: keyed ? [retained] : [],
  };
  const writePlan = (plan: VaultRecovery.VaultReconcilePlanV1 = defaultPlan) =>
    fs.writeFileString(planFile, JSON.stringify(plan), { mode: 0o600 });
  const auth = yield* LocalAuth.LocalAuth;
  const recover = (username: string) =>
    asQuarantine(
      VaultRecovery.recoverAccount({
        ...recoveryOptions,
        username,
        password: newPassword,
      }),
    );
  const reconcile = (confirmDigest?: string) =>
    VaultRecovery.reconcile({ ...recoveryOptions, planFile, confirmDigest });
  const apply = Effect.fn("VaultRecoveryFixture.apply")(function* () {
    const { digest } = yield* asQuarantine(reconcile());
    return yield* asQuarantine(reconcile(digest));
  });
  const exit = () =>
    VaultRecovery.exitRecovery({
      ...recoveryOptions,
      liveFile: keyed ? ringFile : undefined,
      signerFile: undefined,
    });
  const recoverTeam = (role: "admin" | "member") =>
    asQuarantine(
      VaultRecovery.recoverTeam({
        ...recoveryOptions,
        teamId: archiveTeamId,
        username: "verified-member",
        role,
      }),
    );
  const receipts = sql`SELECT encode(evidence_digest, 'hex') AS digest,
    reconciled_at::text AS reconciled_at, operator_label FROM ws_vault_recovery_receipts`;
  const vaultActions = sql`SELECT action, subject_user_id, team_id
    FROM ws_vault_audit_events ORDER BY event_id`;
  const lifecycle = sql`SELECT lifecycle, authority_mode FROM ws_vault_state`;
  return {
    sql,
    fs,
    path,
    directory,
    planFile,
    ringFile,
    key,
    historicalKey,
    incarnation,
    insertItem,
    defaultPlan,
    writePlan,
    recover,
    reconcile,
    apply,
    exit,
    recoverTeam,
    auth,
    receipts,
    vaultActions,
    lifecycle,
  };
});

const recoveryLayer = LocalAuth.layer.pipe(Layer.provideMerge(layer));

const withRecovery = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(recoveryLayer));

const nativePort = process.env["TEAM_HOST_TEST_POSTGRES_PORT"];
const fixtureToolPath = process.env["PATH"];
const offlineRelay = Effect.fn("VaultRecoveryFixture.offlineRelay")(function* (port: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const database = `vault_cut_${NodeCrypto.randomUUID().replaceAll("-", "")}`;
  const owner = `${database}_owner`;
  const runtime = `${database}_runtime`;
  const environment = {
    PATH: fixtureToolPath,
    HOME: path.join(directory, "home"),
    TMPDIR: path.join(directory, "tmp"),
    XDG_CONFIG_HOME: path.join(directory, "config"),
    XDG_RUNTIME_DIR: path.join(directory, "runtime"),
    T3CODE_HOME: path.join(directory, "base"),
    WS_CONNECT_HOST: "127.0.0.1",
    WS_CONNECT_PORT: "8788",
    WS_CONNECT_TRUSTED_PROXY_IP: "127.0.0.1",
    WS_CONNECT_VAULT_ALLOWED_ORIGINS: "https://vault.fixture.test",
  };
  for (const child of [
    environment.HOME,
    environment.TMPDIR,
    environment.XDG_CONFIG_HOME,
    environment.XDG_RUNTIME_DIR,
    environment.T3CODE_HOME,
  ]) {
    yield* fs.makeDirectory(child, { mode: 0o700 });
  }
  const listenerProbe = path.join(directory, "no-listen.mjs");
  yield* fs.writeFileString(
    listenerProbe,
    `import { Server } from "node:net";
Server.prototype.listen = () => { throw new Error("Unexpected HTTP listen attempt"); };
`,
  );
  const entryPoint = NodeURL.fileURLToPath(new URL("./main.ts", import.meta.url));
  const ringFile = path.join(directory, "ring.json");

  function administer(input: string, target = database) {
    return NodeChildProcess.execFileSync(
      "psql",
      [
        "-X",
        "-w",
        "-qAt",
        "-h",
        "127.0.0.1",
        "-p",
        port,
        "-U",
        "postgres",
        "-d",
        target,
        "-v",
        "ON_ERROR_STOP=1",
      ],
      {
        input,
        encoding: "utf8",
        env: environment,
        cwd: directory,
        stdio: ["pipe", "pipe", "pipe"],
      },
    ).trim();
  }

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      administer(
        `DROP DATABASE IF EXISTS ${database};\nDROP ROLE IF EXISTS ${owner}, ${runtime};`,
        "postgres",
      );
    }),
  );
  administer(
    `CREATE ROLE ${owner} LOGIN;\nCREATE ROLE ${runtime} LOGIN;\nCREATE DATABASE ${database} OWNER ${owner};`,
    "postgres",
  );
  administer(`
    REVOKE CONNECT, TEMPORARY ON DATABASE ${database} FROM PUBLIC;
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
  `);

  function childEnvironment(role: string) {
    return {
      ...environment,
      WS_CONNECT_DATABASE_URL: `postgresql://${role}@127.0.0.1:${port}/${database}?sslmode=disable`,
      WS_CONNECT_VAULT_KEY_FILE: ringFile,
    };
  }

  function run(
    args: ReadonlyArray<string>,
    role = owner,
    overrides?: NodeJS.ProcessEnv,
    input?: string,
  ) {
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      ["--import", listenerProbe, entryPoint, ...args],
      { env: { ...childEnvironment(role), ...overrides }, cwd: directory, encoding: "utf8", input },
    );
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr };
  }
  expect(run(["migrate"]).status).toBe(0);
  const key = NodeCrypto.generateKeySync("aes", { length: 256 });
  const canary = sealVaultCanary(keyId, key);
  yield* fs.writeFile(
    ringFile,
    encodeVaultRing({ generation: 1n, activeKeyId: keyId, keys: new Map([[keyId, key]]) }),
    { mode: 0o600 },
  );
  administer(`
    INSERT INTO ws_vault_kek_canaries (kek_id, nonce, ciphertext)
    VALUES ('${keyId}', decode('${Buffer.from(canary.nonce).toString("hex")}', 'hex'),
      decode('${Buffer.from(canary.ciphertext).toString("hex")}', 'hex'));
    UPDATE ws_vault_state SET lifecycle = 'ready', active_kek_id = '${keyId}', kek_generation = 1;
  `);
  return { administer, database, runtime, run, childEnvironment, entryPoint, directory };
});

if (nativePort !== undefined) {
  it.live("runs both mode commands offline with explicit target and operator proof", () =>
    Effect.gen(function* () {
      const { administer, database, runtime, run } = yield* offlineRelay(nativePort);
      const enable = ["vault-enable-exception", "--operator", operatorLabel];
      const disable = ["vault-disable", "--operator", operatorLabel];
      const readMode = () => administer("SELECT authority_mode FROM ws_vault_state");
      const audit = () =>
        administer(
          "SELECT action || ':' || operator_label FROM ws_vault_audit_events ORDER BY event_id",
        );
      expect(run(["vault-enable-exception"]).output).toContain("--operator LABEL");
      expect(run(["vault-enable-exception", "--operator", " "]).output).toContain("operator label");
      expect(run(enable, "postgres").output).toContain("non-superuser maintenance owner");
      administer(`GRANT CONNECT ON DATABASE ${database} TO ${runtime};`);
      expect(run(enable, runtime).output).toContain("non-superuser maintenance owner");
      expect(run(enable).output).toContain("Another PostgreSQL login");
      administer(`REVOKE CONNECT ON DATABASE ${database} FROM ${runtime};`);
      expect(run(enable, undefined, { WS_CONNECT_VAULT_KEY_FILE: undefined }).status).toBe(1);
      expect(readMode()).toBe("disabled");
      expect(audit()).toBe("");
      expect(run(enable)).toMatchObject({ status: 0 });
      expect(readMode()).toBe("exception");
      expect(run(enable).status).toBe(1);
      administer(`
        INSERT INTO ws_connect_users (user_id, username, role, password_hash)
        VALUES ('${userId}', 'withdraw-fixture', 'admin', 'fixture-verifier');
        INSERT INTO ws_connect_sessions (user_id, token_digest, expires_at)
        VALUES ('${userId}', repeat('a', 64), '2100-01-01');
      `);
      const noTransport = {
        WS_CONNECT_TRUSTED_PROXY_IP: undefined,
        WS_CONNECT_VAULT_ALLOWED_ORIGINS: undefined,
        WS_CONNECT_VAULT_INSTALLED_APP_ORIGIN: undefined,
      };
      expect(run(disable, undefined, noTransport)).toMatchObject({ status: 0 });
      expect(administer("SELECT count(*) FROM ws_connect_sessions")).toBe("0");
      expect(run(enable, undefined, noTransport)).toMatchObject({
        status: 1,
        output: expect.stringContaining("WS_CONNECT_TRUSTED_PROXY_IP"),
      });
      expect(readMode()).toBe("disabled");
      expect(run(disable).status).toBe(1);
      expect(audit()).toBe(`authority_enable:${operatorLabel}\nauthority_disable:${operatorLabel}`);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("refuses a mode cut with no qualified proxy configuration", () =>
    Effect.gen(function* () {
      const { administer, run } = yield* offlineRelay(nativePort);
      const enable = ["vault-enable-exception", "--operator", operatorLabel];
      expect(run(enable, undefined, { WS_CONNECT_TRUSTED_PROXY_IP: undefined })).toMatchObject({
        status: 1,
        output: expect.stringContaining("WS_CONNECT_TRUSTED_PROXY_IP"),
      });
      expect(
        run(enable, undefined, {
          WS_CONNECT_VAULT_ALLOWED_ORIGINS: "https://vault.fixture.test/path",
        }),
      ).toMatchObject({
        status: 1,
        output: expect.stringContaining("WS_CONNECT_VAULT_ALLOWED_ORIGINS"),
      });
      expect(administer("SELECT authority_mode FROM ws_vault_state")).toBe("disabled");
      expect(administer("SELECT action FROM ws_vault_audit_events")).toBe("");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "serves stored authority at the production entry point only with verified deployment inputs",
    () =>
      Effect.gen(function* () {
        const fixture = yield* offlineRelay(nativePort);
        const { administer, database, runtime, run, childEnvironment, directory, entryPoint } =
          fixture;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const client = yield* HttpClient.HttpClient;
        const listenerProbe = path.join(directory, "observe-loopback.mjs");
        yield* fs.writeFileString(
          listenerProbe,
          `import { Server } from "node:net";
const listen = Server.prototype.listen;
Server.prototype.listen = function (options, callback) {
  if (options.host !== "127.0.0.1") throw new Error("Non-loopback fixture listener");
  this.on("newListener", (event) => {
    if (event === "checkContinue") queueMicrotask(() => process.send(this.address().port));
  });
  return listen.call(this, { ...options, port: 0 }, callback);
};
`,
        );
        const credentials = {
          username: "verified-vault-admin",
          password: "synthetic relay bootstrap password",
        };
        const verifiedPassword = "synthetic independently verified relay password";
        expect(
          run(
            ["bootstrap-admin", credentials.username, "--password-stdin"],
            undefined,
            undefined,
            `${credentials.password}\n`,
          ).status,
        ).toBe(0);
        administer(`
        GRANT USAGE ON SCHEMA public, drizzle TO ${runtime};
        GRANT SELECT ON drizzle.__drizzle_migrations TO ${runtime};
        GRANT SELECT ON SEQUENCE drizzle.__drizzle_migrations_id_seq TO ${runtime};
        GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${runtime};
        GRANT USAGE, SELECT ON SEQUENCE public.ws_vault_audit_events_event_id_seq TO ${runtime};
      `);
        const publish = () => administer(`GRANT CONNECT ON DATABASE ${database} TO ${runtime};`);
        const unpublish = () =>
          administer(`REVOKE CONNECT ON DATABASE ${database} FROM ${runtime};`);

        const start = Effect.fn("VaultRecoveryFixture.startProductionRelay")(function* () {
          const child = yield* Effect.acquireRelease(
            Effect.sync(() =>
              NodeChildProcess.spawn(
                process.execPath,
                ["--import", listenerProbe, entryPoint, "serve"],
                {
                  env: childEnvironment(runtime),
                  cwd: directory,
                  stdio: ["ignore", "ignore", "ignore", "ipc"],
                },
              ),
            ),
            (child) =>
              Effect.callback<void>((resume) => {
                if (
                  child.pid === undefined ||
                  child.exitCode !== null ||
                  child.signalCode !== null
                ) {
                  return resume(Effect.void);
                }
                child.once("close", () => resume(Effect.void));
                child.kill("SIGTERM");
              }),
          );
          const port = yield* Effect.callback<number>((resume) => {
            child.once("message", (value: unknown) =>
              resume(
                typeof value === "number" && value > 0
                  ? Effect.succeed(value)
                  : Effect.die("Invalid relay listener port."),
              ),
            );
            child.once("error", (error) => resume(Effect.die(error)));
            child.once("exit", (status) =>
              resume(Effect.die(`Relay exited before serving: ${status}.`)),
            );
          });
          const request = (
            target: string,
            init?: {
              readonly method?: "POST" | "PATCH";
              readonly headers?: Readonly<Record<string, string>>;
              readonly body?: string;
            },
          ) =>
            client.execute(
              HttpClientRequest.make(init?.method ?? "GET")(`http://127.0.0.1:${port}${target}`, {
                headers: init?.headers,
                body:
                  init?.body === undefined
                    ? undefined
                    : HttpBody.text(init.body, "application/json"),
              }),
            );
          const headers = { "x-forwarded-proto": "https", origin: "https://vault.fixture.test" };
          const capabilities = request(WS_CONNECT_CAPABILITIES_PATH, { headers }).pipe(
            Effect.flatMap((response) => response.json),
          );
          const login = (password: string) =>
            request(WS_CONNECT_AUTH_PATHS.login, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ ...credentials, password }),
            }).pipe(
              Effect.flatMap((response) => response.json),
              Effect.flatMap(Schema.decodeUnknownEffect(WsConnectAuthResponse)),
            );
          const vault = (
            target: string,
            token: string,
            mutation?: { method: "POST" | "PATCH"; input: unknown },
          ) =>
            request(target, {
              headers: {
                ...headers,
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
              },
              ...(mutation && { method: mutation.method, body: JSON.stringify(mutation.input) }),
            });
          return { capabilities, login, vault };
        });

        publish();
        const previous = yield* Effect.scoped(
          Effect.gen(function* () {
            const { capabilities, login, vault } = yield* start();
            expect(yield* capabilities).not.toHaveProperty("vaultV1");
            const { accessToken } = yield* login(credentials.password);
            const absent = yield* vault(WS_CONNECT_VAULT_PATHS.status, accessToken);
            expect(absent.status).toBe(404);
            expect(absent.headers["cache-control"]).toBe("no-store");
            expect(yield* absent.text).toBe("");
            return accessToken;
          }),
        );
        unpublish();
        expect(run(["vault-enable-exception", "--operator", operatorLabel]).status).toBe(0);
        publish();

        expect(run(["serve"], runtime, { WS_CONNECT_VAULT_KEY_FILE: undefined })).toMatchObject({
          status: 1,
          output: expect.stringContaining("WS_CONNECT_VAULT_KEY_FILE"),
        });
        expect(run(["serve"], runtime, { WS_CONNECT_TRUSTED_PROXY_IP: undefined })).toMatchObject({
          status: 1,
          output: expect.stringContaining("WS_CONNECT_TRUSTED_PROXY_IP"),
        });
        expect(run(["vault-verify"], runtime).status).toBe(0);
        const unverified = yield* Effect.scoped(
          Effect.gen(function* () {
            const { capabilities, login, vault } = yield* start();
            expect(yield* capabilities).toHaveProperty("vaultV1", true);
            expect((yield* vault(WS_CONNECT_VAULT_PATHS.status, previous)).status).toBe(401);
            const { accessToken } = yield* login(credentials.password);
            const status = yield* vault(WS_CONNECT_VAULT_PATHS.status, accessToken);
            expect(yield* status.json).toEqual({
              mode: "exception",
              admitted: false,
            });
            expect((yield* vault(WS_CONNECT_VAULT_PATHS.spaces, accessToken)).status).toBe(403);
            return accessToken;
          }),
        );
        unpublish();
        expect(
          run(
            [
              "vault-recover-account",
              credentials.username,
              "--password-stdin",
              "--operator",
              operatorLabel,
            ],
            undefined,
            undefined,
            `${verifiedPassword}\n`,
          ).status,
        ).toBe(0);
        publish();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { capabilities, login, vault } = yield* start();
            expect((yield* vault(WS_CONNECT_VAULT_PATHS.status, unverified)).status).toBe(401);
            const { accessToken } = yield* login(verifiedPassword);
            const status = yield* vault(WS_CONNECT_VAULT_PATHS.status, accessToken);
            expect(yield* status.json).toEqual({
              mode: "exception",
              admitted: true,
            });
            const audit = yield* vault(WS_CONNECT_VAULT_PATHS.adminAudit, accessToken);
            expect(yield* audit.json).toMatchObject({
              events: [
                { action: "admit_account", operatorLabel, subjectUserId: expect.any(String) },
                { action: "recover_account", operatorLabel, subjectUserId: expect.any(String) },
                { action: "authority_enable", operatorLabel },
              ],
            });
            const value = "synthetic field only for this native fixture";
            const created = yield* vault(WS_CONNECT_VAULT_PATHS.createItem, accessToken, {
              method: "POST",
              input: {
                space: { kind: "private" },
                itemId,
                kind: "note",
                title: "Native Vault fixture",
                fields: [{ label: "Fixture", type: "password", value }],
              },
            });
            expect(created.status).toBe(201);
            expect(yield* created.text).not.toContain(value);
            const privateSpaceId = administer(
              "SELECT space_id FROM ws_vault_spaces WHERE kind = 'private'",
            );
            const itemPath = (route: string) =>
              route.replace(":spaceId", privateSpaceId).replace(":itemId", itemId);
            const revealed = yield* vault(
              itemPath(WS_CONNECT_VAULT_PATHS.revealField),
              accessToken,
              {
                method: "POST",
                input: { expectedVersion: 1, fieldId: "f_1" },
              },
            );
            expect(yield* revealed.json).toEqual({
              itemId,
              version: 1,
              fieldId: "f_1",
              value,
            });
            expect(
              (yield* vault(itemPath(WS_CONNECT_VAULT_PATHS.item), accessToken, {
                method: "PATCH",
                input: { expectedVersion: 1, action: "archive" },
              })).status,
            ).toBe(200);
            expect(
              (yield* vault(itemPath(WS_CONNECT_VAULT_PATHS.purgeItem), accessToken, {
                method: "POST",
                input: { expectedVersion: 2 },
              })).status,
            ).toBe(204);

            expect(yield* capabilities).toHaveProperty("vaultV1", true);
            administer(`
              UPDATE ws_vault_state SET restore_incarnation = '${previousIncarnation}';
              UPDATE ws_vault_accounts SET admitted_incarnation = '${previousIncarnation}'
                WHERE admitted_incarnation IS NOT NULL;
            `);
            const stale = yield* vault(WS_CONNECT_VAULT_PATHS.status, accessToken);
            expect.soft(stale.status).toBe(503);
            expect.soft(yield* stale.json).toEqual({ code: "vault_unavailable" });
            expect(yield* capabilities).not.toHaveProperty("vaultV1");
          }),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(NodeServices.layer, NodeHttpClient.layerNodeHttp)),
      ),
  );

  it.live.each([
    { stage: "issue", credential: "code", expected: "invalid_session" },
    { stage: "redeem", credential: "code", expected: "invalid_invitation" },
    { stage: "ticket", credential: "ticket", expected: "invalid_activation_ticket" },
    { stage: "complete", credential: "ticket", expected: "invalid_activation_ticket" },
    { stage: "login", credential: "code", expected: undefined },
    { stage: "redeem", credential: "code", expected: "invalid_invitation", retainReset: true },
    {
      stage: "complete",
      credential: "ticket",
      expected: "invalid_activation_ticket",
      retainReset: true,
    },
  ] as const)(
    "rechecks a pending $stage across the native PostgreSQL mode cut (case %#)",
    (scenario) =>
      withRecovery(
        Effect.gen(function* () {
          const { stage, credential, expected } = scenario;
          const retainReset = "retainReset" in scenario;
          const fixture = yield* restore(true);
          const { sql, auth } = fixture;
          yield* sql`UPDATE ws_vault_state SET lifecycle = 'ready'`;
          yield* fixture.recover("historical-admin");
          yield* fixture.recover("verified-member");
          const login = { username: "verified-member", password: newPassword };
          const { accessToken } = yield* auth.login({
            username: "historical-admin",
            password: newPassword,
          });
          yield* auth.awaitAuditCleanup;
          const issue = auth.issueInvitation(accessToken, { purpose: "reset", userId: memberId });
          const { code } = yield* issue;
          const token = credential === "code" ? code : (yield* auth.redeemInvitation(code)).ticket;
          const changeMode = VaultRecovery.changeMode({
            ...recoveryOptions,
            command: "enable",
            liveFile: fixture.ringFile,
            signerFile: undefined,
          });
          const atStatement = yield* Deferred.make<void>();
          const releaseStatement = yield* Deferred.make<void>();
          if (stage === "ticket") {
            const held = yield* sql
              .withTransaction(
                auth
                  .authorizeActivation(token)
                  .pipe(
                    Effect.andThen(Deferred.succeed(atStatement, undefined)),
                    Effect.andThen(Deferred.await(releaseStatement)),
                  ),
              )
              .pipe(Effect.forkScoped);
            yield* Effect.raceFirst(
              Deferred.await(atStatement),
              Fiber.join(held).pipe(
                Effect.andThen(Effect.die("Ticket check did not reach the barrier.")),
              ),
            );
            const blocked = yield* Effect.result(
              sql`SELECT 1 FROM ws_vault_state FOR UPDATE NOWAIT`,
            );
            expect
              .soft(blocked)
              .toMatchObject({ failure: { reason: { cause: { code: "55P03" } } } });
            const acquiringState = yield* Deferred.make<void>();
            const enable = yield* asQuarantine(changeMode, (statement) =>
              /from "ws_vault_state".*for update/isu.test(statement.compile()[0])
                ? Deferred.succeed(acquiringState, undefined).pipe(Effect.as(statement))
                : Effect.succeed(statement),
            ).pipe(Effect.forkScoped);
            yield* Effect.raceFirst(
              Deferred.await(acquiringState),
              Fiber.join(enable).pipe(
                Effect.andThen(Effect.die("Enable did not reach its state lock.")),
              ),
            );
            yield* Deferred.succeed(releaseStatement, undefined);
            yield* Fiber.join(held);
            yield* Fiber.join(enable);
            expect(yield* Effect.result(auth.authorizeActivation(token))).toMatchObject({
              failure: { code: expected },
            });
            return;
          }

          const operation = {
            issue: issue.pipe(Effect.asVoid),
            redeem: auth.redeemInvitation(token).pipe(Effect.asVoid),
            complete: auth.completeActivation(token, noLongerUsedPassword).pipe(Effect.asVoid),
            login: auth.login(login).pipe(Effect.asVoid),
          }[stage];
          const statements: Array<string> = [];
          const pending = yield* operation.pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              const query = statement.compile()[0].toLowerCase();
              statements.push(query);
              const atCut =
                stage === "issue"
                  ? query.includes("pg_advisory_xact_lock")
                  : query.includes("locked_vault_state") && query.includes("for update");
              return atCut
                ? Deferred.succeed(atStatement, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseStatement)),
                    Effect.as(statement),
                  )
                : Effect.succeed(statement);
            }),
            Effect.result,
            Effect.forkScoped,
          );
          yield* Effect.raceFirst(
            Deferred.await(atStatement),
            Fiber.join(pending).pipe(
              Effect.andThen(Effect.die("Credential operation skipped its lock.")),
            ),
          );
          const invitationRevision = sql`SELECT xmin::text AS revision FROM ws_connect_invitations`;
          const before = yield* invitationRevision;
          const cut = retainReset
            ? sql`UPDATE ws_vault_state SET authority_mode = 'exception'`.pipe(Effect.asVoid)
            : asQuarantine(changeMode).pipe(Effect.asVoid);
          yield* cut.pipe(Effect.ensuring(Deferred.succeed(releaseStatement, undefined)));
          const outcome = yield* Fiber.join(pending);
          if (expected !== undefined) {
            expect(outcome).toMatchObject({ failure: { code: expected } });
          } else {
            expect(outcome._tag).toBe("Success");
            expect(yield* sql`SELECT user_id FROM ws_connect_sessions`).toEqual([
              { user_id: memberId },
            ]);
          }
          expect(yield* invitationRevision).toEqual(retainReset ? before : []);
          if (retainReset) {
            expect(before).toHaveLength(1);
            expect(statements).toHaveLength(3);
          }
          expect(
            yield* sql`SELECT 1 FROM ws_vault_accounts WHERE admitted_incarnation IS NOT NULL`,
          ).toEqual([]);
        }),
      ),
  );
}

it.effect("allows a ready first provision with no reconciliation receipt", () =>
  withRecovery(
    Effect.gen(function* () {
      const fixture = yield* restore(true);
      yield* fixture.sql`UPDATE ws_vault_state SET lifecycle = 'ready'`;
      expect(yield* fixture.receipts).toEqual([]);
      yield* asQuarantine(
        VaultRecovery.changeMode({
          ...recoveryOptions,
          command: "enable",
          liveFile: fixture.ringFile,
          signerFile: undefined,
        }),
      );
      expect(yield* fixture.lifecycle).toEqual([
        { lifecycle: "ready", authority_mode: "exception" },
      ]);
      expect((yield* fixture.vaultActions).at(-1)?.action).toBe("authority_enable");
    }),
  ),
);

it.effect("enables Vault after a keyless recovery exit and first activation", () =>
  withRecovery(
    Effect.gen(function* () {
      const fixture = yield* restore();
      const { sql, incarnation, fs, path, directory, ringFile: liveFile } = fixture;
      yield* fixture.recover("historical-admin");
      yield* fixture.recover("verified-member");
      yield* fixture.writePlan();
      yield* fixture.apply();
      yield* asQuarantine(fixture.exit());
      expect(
        yield* sql`SELECT kek_generation::int AS generation FROM ws_vault_recovery_receipts
        WHERE restore_incarnation = ${incarnation}`,
      ).toEqual([{ generation: 0 }]);
      expect((yield* VaultKeyring.verify(undefined, undefined, "serve")).witness).toBeUndefined();

      const staging = path.join(directory, "staging");
      yield* fs.makeDirectory(staging, { mode: 0o700 });
      const paths = {
        liveFile,
        signerFile: undefined,
        ringFile: path.join(staging, "ring.json"),
        canaryFile: path.join(staging, "canary.json"),
      };
      yield* VaultKeyring.prepare(paths);
      const activated = yield* VaultKeyring.activate({ ...paths, operatorLabel });
      expect((yield* VaultKeyring.verify(liveFile, undefined)).status).toEqual(activated);
      yield* asQuarantine(
        VaultRecovery.changeMode({
          ...recoveryOptions,
          command: "enable",
          liveFile,
          signerFile: undefined,
        }),
      );
      expect(yield* fixture.lifecycle).toEqual([
        { lifecycle: "ready", authority_mode: "exception" },
      ]);
      expect((yield* fixture.vaultActions).at(-1)?.action).toBe("authority_enable");
    }),
  ),
);

it.effect(
  "fences both mode cuts after reconciliation without losing activation codes or items",
  () =>
    withRecovery(
      Effect.gen(function* () {
        const fixture = yield* restore(true);
        const { sql, auth, incarnation } = fixture;
        const changeMode = (command: "enable" | "disable", transform?: Statement.Transformer) =>
          asQuarantine(
            VaultRecovery.changeMode({
              ...recoveryOptions,
              command,
              liveFile: fixture.ringFile,
              signerFile: undefined,
            }),
            transform,
          );
        yield* fixture.insertItem(independentItem(fixture.key));
        yield* fixture.recover("historical-admin");
        yield* fixture.recover("verified-member");
        yield* fixture.writePlan();
        yield* fixture.apply();
        expect(yield* Effect.result(changeMode("enable"))).toMatchObject({
          failure: { message: expect.stringContaining("ready") },
        });
        yield* asQuarantine(fixture.exit());
        expect(yield* sql`SELECT restore_incarnation FROM ws_vault_recovery_receipts`).toEqual([
          { restore_incarnation: incarnation },
        ]);
        const old = yield* auth.login({ username: "historical-admin", password: newPassword });
        yield* auth.awaitAuditCleanup;
        const { code: activation } = yield* auth.issueInvitation(old.accessToken, {
          purpose: "activate",
          username: "new-human",
        });
        const { code: resetCode } = yield* auth.issueInvitation(old.accessToken, {
          purpose: "reset",
          userId: memberId,
        });
        const { ticket } = yield* auth.redeemInvitation(resetCode);
        yield* sql`UPDATE ws_vault_accounts SET admitted_incarnation = ${incarnation}`;
        const authorities = sql`SELECT user_id, auth_epoch::int, admitted_incarnation, recovered_incarnation
        FROM ws_vault_accounts ORDER BY user_id`;
        const oldAuthorities = yield* authorities;
        const oldAudit = yield* fixture.vaultActions;
        const oldItems = yield* sql`SELECT * FROM ws_vault_items`;

        yield* sql`UPDATE ws_vault_recovery_receipts SET kek_generation = 1`;
        expect(yield* Effect.result(changeMode("enable"))).toMatchObject({
          failure: { message: expect.stringContaining("receipt") },
        });
        expect(yield* fixture.lifecycle).toEqual([
          { lifecycle: "ready", authority_mode: "disabled" },
        ]);
        expect(yield* authorities).toEqual(oldAuthorities);
        expect(yield* fixture.vaultActions).toEqual(oldAudit);
        expect(yield* sql`SELECT * FROM ws_vault_items`).toEqual(oldItems);
        yield* auth.authorizeActivation(ticket);
        yield* auth.session(old.accessToken);
        yield* sql`UPDATE ws_vault_recovery_receipts SET kek_generation =
        (SELECT kek_generation FROM ws_vault_state)`;

        expect(
          yield* Effect.result(
            changeMode("enable", (statement) =>
              statement.compile()[0].startsWith('insert into "ws_vault_audit_events"')
                ? Effect.succeed(sql`SELECT 1 / 0`)
                : Effect.succeed(statement),
            ),
          ),
        ).toMatchObject({ _tag: "Failure" });
        expect(yield* authorities).toEqual(oldAuthorities);
        expect(yield* fixture.vaultActions).toEqual(oldAudit);
        yield* auth.authorizeActivation(ticket);
        yield* auth.session(old.accessToken);

        for (const [command, mode, action, verifyOwners] of [
          ["enable", "exception", "authority_enable", true],
          ["disable", "disabled", "authority_disable", false],
          ["enable", "exception", "authority_enable", false],
        ] as const) {
          const before = yield* authorities;
          yield* changeMode(command);
          expect(yield* fixture.lifecycle).toEqual([{ lifecycle: "ready", authority_mode: mode }]);
          expect(yield* authorities).toEqual(
            before.map((row) => ({
              ...row,
              auth_epoch: Number(row.auth_epoch) + 1,
              admitted_incarnation: null,
              recovered_incarnation: null,
            })),
          );
          expect((yield* fixture.vaultActions).at(-1)?.action).toBe(action);
          expect(yield* sql`SELECT 1 FROM ws_connect_sessions`).toEqual([]);
          expect(yield* sql`SELECT purpose FROM ws_connect_invitations`).toEqual([
            { purpose: "activate" },
          ]);
          if (verifyOwners) {
            expect(yield* Effect.result(auth.session(old.accessToken))).toMatchObject({
              failure: { code: "invalid_session" },
            });
            expect(yield* Effect.result(auth.authorizeActivation(ticket))).toMatchObject({
              failure: { code: "invalid_activation_ticket" },
            });
            yield* fixture.recover("historical-admin");
            yield* fixture.recover("verified-member");
            yield* auth.login({ username: "verified-member", password: newPassword });
          }
        }
        const activationGrant = yield* auth.redeemInvitation(activation);
        const newMember = yield* auth.completeActivation(activationGrant.ticket, newPassword);
        expect(yield* auth.session(newMember.accessToken)).toMatchObject({
          account: { username: "new-human" },
        });
        expect(
          yield* sql`SELECT 1 FROM ws_vault_accounts WHERE user_id = ${newMember.account.userId}`,
        ).toEqual([]);
        expect(yield* sql`SELECT * FROM ws_vault_items`).toEqual(oldItems);
        expect(
          yield* sql`SELECT action, operator_label FROM ws_vault_audit_events
          WHERE action IN ('authority_enable', 'authority_disable') ORDER BY event_id`,
        ).toEqual(
          ["authority_enable", "authority_disable", "authority_enable"].map((action) => ({
            action,
            operator_label: operatorLabel,
          })),
        );
      }),
    ),
);

it.effect.each([
  { lifecycle: "unprovisioned", mode: "disabled", admit: false },
  { lifecycle: "recovery", mode: "disabled", admit: false },
  { lifecycle: "ready", mode: "disabled", admit: false },
  { lifecycle: "ready", mode: "exception", admit: true },
] as const)(
  "recovers verified owners with the admission appropriate to $lifecycle/$mode",
  ({ lifecycle, mode, admit }) =>
    withRecovery(
      Effect.gen(function* () {
        const fixture = yield* restore(lifecycle === "ready");
        const { sql, incarnation, auth, recover } = fixture;
        yield* sql`UPDATE ws_vault_state SET lifecycle = ${lifecycle}, authority_mode = ${mode}`;
        yield* sql`UPDATE ws_vault_accounts SET admitted_incarnation = ${previousIncarnation}`;
        yield* recover("historical-admin");
        yield* recover("verified-member");
        expect(
          yield* sql`SELECT user_id, admitted_incarnation, recovered_incarnation
        FROM ws_vault_accounts ORDER BY user_id`,
        ).toEqual(
          [userId, memberId].map((id) => ({
            user_id: id,
            admitted_incarnation: admit ? incarnation : null,
            recovered_incarnation: incarnation,
          })),
        );
        expect((yield* fixture.vaultActions).map(({ action }) => action)).toEqual([
          "recovery_fence",
          "recover_account",
          ...(admit ? ["admit_account"] : []),
          "recover_account",
          ...(admit ? ["admit_account"] : []),
        ]);
        if (admit) {
          yield* fixture.recoverTeam("member");
          expect(
            yield* fixture.sql`SELECT archived_at IS NOT NULL AS archived FROM ws_connect_teams
          WHERE id = ${archiveTeamId}`,
          ).toEqual([{ archived: true }]);
          const signedIn = yield* auth.login({
            username: "historical-admin",
            password: newPassword,
          });
          const rotated = yield* auth.changePassword(signedIn.accessToken, {
            currentPassword: newPassword,
            newPassword: noLongerUsedPassword,
          });
          expect(yield* Effect.result(auth.session(signedIn.accessToken))).toMatchObject({
            failure: { code: "invalid_session" },
          });
          expect(yield* auth.session(rotated.accessToken)).toMatchObject({ account: { userId } });
          const adminAuthority = sql`SELECT admitted_incarnation, auth_epoch::int
          FROM ws_vault_accounts WHERE user_id = ${userId}`;
          const [before] = yield* adminAuthority;
          expect(before?.admitted_incarnation).toBe(incarnation);
          yield* auth.resetAdminPassword({ username: "historical-admin", password: newPassword });
          expect(yield* adminAuthority).toEqual([
            { admitted_incarnation: null, auth_epoch: Number(before?.auth_epoch) + 1 },
          ]);
          expect(yield* Effect.result(auth.session(rotated.accessToken))).toMatchObject({
            failure: { code: "invalid_session" },
          });
        }
      }),
    ),
);

it.effect(
  "recovers both owner passwords, reconciles exact authority, and keeps item reservations",
  () =>
    withRecovery(
      Effect.gen(function* () {
        const fixture = yield* restore(true);
        const { sql, key, incarnation, receipts, vaultActions, lifecycle } = fixture;
        yield* fixture.insertItem(independentItem(key));
        yield* fixture.insertItem(
          independentItem(key, undefined, undefined, {
            ...itemCoordinates,
            spaceId: alternateSpaceId,
            itemId: discardedItemId,
          }),
        );
        yield* sql`INSERT INTO ws_vault_spaces (space_id, kind, owner_user_id)
          VALUES (${closingSpaceId}, 'private', ${futureClosureId})`;
        const closingItem = { spaceId: closingSpaceId, itemId: closingItemId, version: 2 };
        yield* fixture.insertItem(
          independentItem(key, undefined, undefined, {
            ...itemCoordinates,
            ...closingItem,
          }),
        );
        yield* fixture.writePlan({
          ...fixture.defaultPlan,
          teams: [
            { ...fixture.defaultPlan.teams[0]!, archived: true },
            { teamId: archiveTeamId, archived: false, members: [adminEntry] },
          ],
          retainItems: [retained, closingItem],
        });
        expect((yield* Effect.result(asQuarantine(fixture.reconcile())))._tag).toBe("Failure");
        expect((yield* Effect.result(fixture.recover("pending-member")))._tag).toBe("Failure");
        yield* fixture.recover("historical-admin");
        yield* fixture.recover("verified-member");
        expect(
          yield* sql`
      SELECT user_id, admitted_incarnation, recovered_incarnation, auth_epoch::int
      FROM ws_vault_accounts ORDER BY user_id
    `,
        ).toEqual([
          {
            user_id: userId,
            admitted_incarnation: null,
            recovered_incarnation: incarnation,
            auth_epoch: 14,
          },
          {
            user_id: memberId,
            admitted_incarnation: null,
            recovered_incarnation: incarnation,
            auth_epoch: 2,
          },
        ]);
        expect(yield* sql`SELECT 1 FROM ws_connect_sessions`).toEqual([]);
        expect(yield* sql`SELECT 1 FROM ws_connect_invitations`).toEqual([]);
        expect(
          yield* Effect.result(
            fixture.auth.login({ username: "verified-member", password: newPassword }),
          ),
        ).toMatchObject({ failure: { code: "invalid_credentials" } });

        const preview = yield* asQuarantine(fixture.reconcile());
        expect(preview).toMatchObject({
          digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
          applied: false,
          counts: {
            accounts: 2,
            closedAccounts: 1,
            disabledAccounts: 1,
            retainItems: 2,
            purgeItems: 1,
            teams: 2,
          },
        });
        expect(yield* receipts).toEqual([]);
        expect(yield* sql`SELECT 1 FROM ws_vault_items`).toHaveLength(3);
        const result = yield* asQuarantine(fixture.reconcile(preview.digest));
        expect(result.applied).toBe(true);
        const saved = yield* receipts;
        expect(saved).toMatchObject([
          { digest: preview.digest.slice(7), operator_label: operatorLabel },
        ]);
        expect(
          yield* sql`
      SELECT user_id, username, state, enabled, password_hash IS NULL AS hash_cleared, library_disposition
      FROM ws_connect_users WHERE user_id IN (${omittedId}, ${futureClosureId}) ORDER BY user_id
    `,
        ).toEqual([
          {
            user_id: omittedId,
            username: "omitted-member",
            state: "active",
            enabled: false,
            hash_cleared: false,
            library_disposition: null,
          },
          {
            user_id: futureClosureId,
            username: "pending-member",
            state: "closed",
            enabled: false,
            hash_cleared: true,
            library_disposition: "kept",
          },
        ]);
        expect(yield* sql`SELECT item_id FROM ws_vault_items ORDER BY item_id`).toEqual([
          { item_id: itemId },
          { item_id: closingItemId },
        ]);
        expect(
          yield* sql`SELECT legacy_default, archived_at IS NOT NULL AS archived
        FROM ws_connect_teams ORDER BY legacy_default`,
        ).toEqual([
          { legacy_default: false, archived: false },
          { legacy_default: true, archived: true },
        ]);
        expect(yield* sql`SELECT item_id FROM ws_vault_item_ids ORDER BY item_id`).toEqual([
          { item_id: itemId },
          { item_id: discardedItemId },
          { item_id: closingItemId },
        ]);
        expect(yield* sql`SELECT space_id FROM ws_vault_spaces ORDER BY space_id`).toEqual([
          { space_id: spaceId },
          { space_id: alternateSpaceId },
          { space_id: closingSpaceId },
        ]);
        yield* asQuarantine(fixture.reconcile(preview.digest));
        expect(yield* receipts).toEqual(saved);
        const events = yield* vaultActions;
        expect(events.map(({ action }) => action)).toEqual([
          "recovery_fence",
          "recover_account",
          "recover_account",
          "recovery_reconcile",
        ]);
        expect(events.slice(1, 3).map(({ subject_user_id }) => subject_user_id)).toEqual([
          userId,
          memberId,
        ]);

        yield* asQuarantine(fixture.exit());
        expect(yield* lifecycle).toEqual([{ lifecycle: "ready", authority_mode: "disabled" }]);
        expect((yield* vaultActions).at(-1)?.action).toBe("recovery_exit");
        for (const [username, role] of [
          ["historical-admin", "admin"],
          ["verified-member", "member"],
        ] as const) {
          expect(
            (yield* fixture.auth.login({ username, password: newPassword })).account.role,
          ).toBe(role);
        }
        const statements: Array<string> = [];
        yield* fixture.auth
          .resetAdminPassword({
            username: "historical-admin",
            password: noLongerUsedPassword,
          })
          .pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) =>
              Effect.sync(() => {
                statements.push(statement.compile()[0]);
                return statement;
              }),
            ),
          );
        expect(yield* receipts).toEqual(saved);
        expect(
          statements.some((statement) => statement.includes("ws_vault_recovery_receipts")),
        ).toBe(false);
        expect(statements).toHaveLength(8);
      }),
    ),
);

it.effect(
  "invalidates the receipt only for committed authority changes and exits verified keyless",
  () =>
    withRecovery(
      Effect.gen(function* () {
        const fixture = yield* restore();
        yield* fixture.recover("historical-admin");
        yield* fixture.recover("verified-member");
        yield* fixture.recoverTeam("member");
        // Match the recovered archived roster so that the later same-role repair is a no-op.
        yield* fixture.writePlan({
          ...fixture.defaultPlan,
          teams: [
            fixture.defaultPlan.teams[0]!,
            { teamId: archiveTeamId, archived: true, members: [memberEntry] },
          ],
        });
        yield* fixture.apply();
        const saved = yield* fixture.receipts;
        expect(
          yield* Effect.result(
            asQuarantine(
              fixture.auth.resetAdminPassword(
                {
                  username: "verified-member",
                  password: noLongerUsedPassword,
                },
                recoveryTarget,
              ),
            ),
          ),
        ).toMatchObject({ failure: { code: "admin_required" } });
        yield* fixture.recoverTeam("member");
        expect(yield* fixture.receipts).toEqual(saved);

        yield* fixture.recoverTeam("admin");
        expect(yield* fixture.receipts).toEqual([]);
        expect(
          yield* fixture.sql`SELECT archived_at IS NOT NULL AS archived FROM ws_connect_teams
      WHERE id = ${archiveTeamId}`,
        ).toEqual([{ archived: true }]);
        expect((yield* fixture.vaultActions).at(-1)).toMatchObject({
          action: "team_recover",
          subject_user_id: memberId,
          team_id: archiveTeamId,
        });
        expect(
          yield* fixture.sql`SELECT actor_id, team_id, target_id FROM ws_connect_audit_events
      WHERE action = 'membership.recover' ORDER BY occurred_at, id`,
        ).toEqual([
          { actor_id: null, team_id: archiveTeamId, target_id: memberId },
          { actor_id: null, team_id: archiveTeamId, target_id: memberId },
        ]);
        expect((yield* Effect.result(asQuarantine(fixture.exit())))._tag).toBe("Failure");

        yield* fixture.apply();
        yield* fixture.recover("verified-member");
        expect(yield* fixture.receipts).toEqual([]);
        yield* fixture.apply();
        const beforeReset = yield* fixture.vaultActions;
        yield* asQuarantine(
          fixture.auth.resetAdminPassword(
            {
              username: "historical-admin",
              password: noLongerUsedPassword,
            },
            recoveryTarget,
          ),
        );
        expect(yield* fixture.receipts).toEqual([]);
        expect(yield* fixture.vaultActions).toEqual(beforeReset);
        expect(
          yield* fixture.sql`SELECT admitted_incarnation, recovered_incarnation
      FROM ws_vault_accounts WHERE user_id = ${userId}`,
        ).toEqual([{ admitted_incarnation: null, recovered_incarnation: null }]);
        expect((yield* Effect.result(asQuarantine(fixture.reconcile())))._tag).toBe("Failure");
        yield* fixture.recover("historical-admin");
        yield* fixture.apply();
        yield* asQuarantine(fixture.exit());
        expect(yield* fixture.lifecycle).toEqual([
          { lifecycle: "unprovisioned", authority_mode: "disabled" },
        ]);
      }),
    ),
);

it.effect.each([
  {
    name: "old value tag",
    corrupt: (envelope: ReturnType<typeof independentItem>) => ({
      ...envelope,
      valueCiphertext: badTag(envelope.valueCiphertext),
    }),
  },
  { name: "wrong value id", values: '[{"id":"f_4","value":""}]' },
  { name: "wrong value count", values: "[]" },
  {
    name: "wrong metadata count",
    corrupt: (envelope: ReturnType<typeof independentItem>) => ({ ...envelope, fieldCount: 2 }),
  },
  {
    name: "cross-space substitution",
    corrupt: (envelope: ReturnType<typeof independentItem>) => ({
      ...envelope,
      spaceId: alternateSpaceId,
    }),
  },
  {
    name: "cross-revision substitution",
    corrupt: (envelope: ReturnType<typeof independentItem>) => ({ ...envelope, version: 3 }),
  },
  {
    name: "last item in a later batch",
    prefix: 32,
    corrupt: (envelope: ReturnType<typeof independentItem>) => ({
      ...envelope,
      valueCiphertext: badTag(envelope.valueCiphertext),
    }),
  },
] as ReadonlyArray<{
  name: string;
  values?: string;
  prefix?: number;
  corrupt?: (envelope: ReturnType<typeof independentItem>) => ReturnType<typeof independentItem>;
}>)("keeps quarantine on $name", ({ values, prefix = 0, corrupt }) =>
  withRecovery(
    Effect.gen(function* () {
      const fixture = yield* restore(true);
      const coordinates = { ...itemCoordinates, kekId: historicalKeyId };
      const envelope = independentItem(fixture.historicalKey, undefined, values, coordinates);
      const row = corrupt?.(envelope) ?? envelope;
      const prefixItems = [];
      for (let index = 0; index < prefix; index++) {
        const earlier = {
          ...coordinates,
          itemId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        };
        prefixItems.push({
          itemId: earlier.itemId,
          spaceId: earlier.spaceId,
          version: earlier.version,
        });
        yield* fixture.insertItem(
          independentItem(fixture.historicalKey, undefined, undefined, earlier),
        );
      }
      yield* fixture.insertItem(row);
      yield* fixture.writePlan({
        ...fixture.defaultPlan,
        retainItems: [
          ...prefixItems,
          { spaceId: row.spaceId, itemId: row.itemId, version: row.version },
        ],
      });
      yield* fixture.recover("historical-admin");
      yield* fixture.recover("verified-member");
      yield* fixture.apply();
      const before = yield* fixture.receipts;
      const result = yield* Effect.result(asQuarantine(fixture.exit()));
      expect(Result.isFailure(result) && result.failure.message).toMatch(
        /authenticate a retained Vault item/u,
      );
      expect(yield* fixture.lifecycle).toEqual([
        { lifecycle: "recovery", authority_mode: "disabled" },
      ]);
      expect(yield* fixture.receipts).toEqual(before);
      expect((yield* fixture.vaultActions).at(-1)?.action).toBe("recovery_reconcile");
    }),
  ),
);

it.effect("checks the exact plan bytes again after acquiring the state lock", () =>
  withRecovery(
    Effect.gen(function* () {
      const fixture = yield* restore();
      yield* fixture.recover("historical-admin");
      yield* fixture.recover("verified-member");
      yield* fixture.writePlan();
      const { digest } = yield* asQuarantine(fixture.reconcile());
      const changed = yield* Effect.result(
        asQuarantine(fixture.reconcile(digest), (statement) =>
          statement.compile()[0].includes('from "ws_vault_state"') &&
          statement.compile()[0].includes("for update")
            ? fixture.fs
                .writeFileString(fixture.planFile, JSON.stringify(fixture.defaultPlan) + "\n")
                .pipe(Effect.orDie, Effect.as(statement))
            : Effect.succeed(statement),
        ),
      );
      expect(Result.isFailure(changed) && changed.failure.message).toMatch(/digest changed/u);
      expect(yield* fixture.receipts).toEqual([]);
      expect((yield* fixture.vaultActions).at(-1)?.action).toBe("recover_account");
    }),
  ),
);

it.effect.each([
  { name: "unknown member", encode: (plan: object) => JSON.stringify({ ...plan, secret: "" }) },
  {
    name: "duplicate member",
    encode: (plan: object) =>
      JSON.stringify(plan).replace('"version":1', '"version":1,"versio\u006e":1'),
  },
  { name: "wrong plan version", encode: (plan: object) => JSON.stringify({ ...plan, version: 2 }) },
  {
    name: "nonpositive item version",
    encode: (plan: object) =>
      JSON.stringify({ ...plan, retainItems: [{ ...retained, version: 0 }] }),
  },
  { name: "oversized input", encode: () => " ".repeat(16 * 1024 * 1024 + 1) },
])("refuses a plan with $name without creating a receipt", ({ encode }) =>
  withRecovery(
    Effect.gen(function* () {
      const fixture = yield* restore();
      yield* fixture.fs.writeFileString(fixture.planFile, encode(fixture.defaultPlan), {
        mode: 0o600,
      });
      const result = yield* Effect.result(asQuarantine(fixture.reconcile()));
      expect(Result.isFailure(result) && result.failure.message).toMatch(/plan file/u);
      expect(yield* fixture.receipts).toEqual([]);
    }),
  ),
);

it.effect.each([
  { keyed: true, problem: "permissions", message: /owned regular file with mode 0600/u },
  { keyed: true, problem: "overlap", message: /separate paths.*signer/u },
  { keyed: false, problem: "unreadable", message: /missing, empty or too large/u },
  { keyed: false, problem: "overlap", message: /separate paths.*signer/u },
] as const)("refuses configured ring $problem with keyed=$keyed", ({ keyed, problem, message }) =>
  withRecovery(
    Effect.gen(function* () {
      const fixture = yield* restore(keyed);
      yield* fixture.recover("historical-admin");
      yield* fixture.recover("verified-member");
      yield* fixture.writePlan({ ...fixture.defaultPlan, retainItems: [] });
      yield* fixture.apply();
      if (problem === "permissions") yield* fixture.fs.chmod(fixture.ringFile, 0o644);
      const result = yield* Effect.result(
        asQuarantine(
          VaultRecovery.exitRecovery({
            ...recoveryOptions,
            liveFile: fixture.ringFile,
            signerFile: problem === "overlap" ? fixture.ringFile : undefined,
          }),
        ),
      );
      expect(Result.isFailure(result) && result.failure.message).toMatch(message);
      expect(yield* fixture.lifecycle).toEqual([
        { lifecycle: "recovery", authority_mode: "disabled" },
      ]);
    }),
  ),
);

it.effect("refuses a ring file replaced at the mode command's installation lock", () =>
  withRecovery(
    Effect.gen(function* () {
      const fixture = yield* restore(true);
      yield* fixture.sql`UPDATE ws_vault_state SET lifecycle = 'ready'`;
      const replacement = fixture.path.join(fixture.directory, "replacement-ring.json");
      yield* fixture.fs.writeFile(replacement, yield* fixture.fs.readFile(fixture.ringFile), {
        mode: 0o600,
      });
      const previousAudit = yield* fixture.vaultActions;
      const result = yield* Effect.result(
        asQuarantine(
          VaultRecovery.changeMode({
            ...recoveryOptions,
            command: "enable",
            liveFile: fixture.ringFile,
            signerFile: undefined,
          }),
          (statement) =>
            statement.compile()[0].includes("pg_advisory_xact_lock")
              ? fixture.fs
                  .rename(replacement, fixture.ringFile)
                  .pipe(Effect.orDie, Effect.as(statement))
              : Effect.succeed(statement),
        ),
      );
      expect(result).toMatchObject({
        failure: { message: expect.stringContaining("keyring changed") },
      });
      expect(yield* fixture.lifecycle).toEqual([
        { lifecycle: "ready", authority_mode: "disabled" },
      ]);
      expect(yield* fixture.vaultActions).toEqual(previousAudit);
    }),
  ),
);

it.effect("refuses a ring file changed at the final installation lock", () =>
  withRecovery(
    Effect.gen(function* () {
      const fixture = yield* restore(true);
      yield* fixture.recover("historical-admin");
      yield* fixture.recover("verified-member");
      yield* fixture.writePlan({ ...fixture.defaultPlan, retainItems: [] });
      yield* fixture.apply();
      let acquisitions = 0;
      const result = yield* Effect.result(
        asQuarantine(fixture.exit(), (statement) =>
          statement.compile()[0].includes("pg_advisory_xact_lock") && ++acquisitions === 2
            ? fixture.fs.chmod(fixture.ringFile, 0o644).pipe(Effect.orDie, Effect.as(statement))
            : Effect.succeed(statement),
        ),
      );
      expect(acquisitions).toBe(2);
      expect(Result.isFailure(result) && result.failure.message).toMatch(/keyring changed/u);
      expect(yield* fixture.lifecycle).toEqual([
        { lifecycle: "recovery", authority_mode: "disabled" },
      ]);
    }),
  ),
);

it.effect.each(["file", "parent"] as const)("refuses a plan with a symlinked %s", (linked) =>
  withRecovery(
    Effect.gen(function* () {
      const fixture = yield* restore();
      yield* fixture.writePlan();
      const alias = fixture.path.join(fixture.directory, "alias");
      yield* fixture.fs.symlink(linked === "file" ? fixture.planFile : fixture.directory, alias);
      const planFile =
        linked === "file"
          ? alias
          : fixture.path.join(alias, fixture.path.basename(fixture.planFile));
      const result = yield* Effect.result(
        asQuarantine(
          VaultRecovery.reconcile({
            ...recoveryOptions,
            planFile,
          }),
        ),
      );
      expect(Result.isFailure(result) && result.failure.message).toMatch(/plan file/u);
      expect(yield* fixture.receipts).toEqual([]);
    }),
  ),
);

it.effect.each(["recovery_reconcile", "recovery_exit"] as const)(
  "rolls back changes when PostgreSQL refuses the %s commit",
  (action) =>
    withRecovery(
      Effect.gen(function* () {
        const fixture = yield* restore();
        const { sql } = fixture;
        yield* fixture.recover("historical-admin");
        yield* fixture.recover("verified-member");
        yield* fixture.writePlan();
        const { digest } = yield* asQuarantine(fixture.reconcile());
        if (action === "recovery_exit") yield* asQuarantine(fixture.reconcile(digest));
        yield* sql`CREATE TABLE fixture_parent (id integer PRIMARY KEY)`;
        yield* sql`CREATE TABLE fixture_deferred (
      id integer REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED)`;
        yield* sql`CREATE FUNCTION refuse_fixture_commit() RETURNS trigger LANGUAGE plpgsql AS
      'BEGIN INSERT INTO fixture_deferred VALUES (1); RETURN NEW; END;'`;
        yield* sql.unsafe(`
      CREATE TRIGGER fixture_commit AFTER INSERT ON ws_vault_audit_events FOR EACH ROW
      WHEN (NEW.action = '${action}') EXECUTE FUNCTION refuse_fixture_commit()
    `);
        const before = yield* fixture.receipts;
        const beforeEvents = yield* fixture.vaultActions;
        const beforeAccounts =
          yield* sql`SELECT user_id, enabled, state FROM ws_connect_users ORDER BY user_id`;
        const operation = Effect.gen(function* () {
          if (action === "recovery_exit") {
            yield* fixture.exit();
          } else {
            yield* fixture.reconcile(digest);
          }
        });
        expect((yield* Effect.exit(asQuarantine(operation)))._tag).toBe("Failure");
        expect(yield* fixture.receipts).toEqual(before);
        expect(yield* fixture.vaultActions).toEqual(beforeEvents);
        expect(
          yield* sql`SELECT user_id, enabled, state FROM ws_connect_users ORDER BY user_id`,
        ).toEqual(beforeAccounts);
        expect(yield* fixture.lifecycle).toEqual([
          { lifecycle: "recovery", authority_mode: "disabled" },
        ]);
        yield* sql`DROP TRIGGER fixture_commit ON ws_vault_audit_events`;
        yield* asQuarantine(operation);
      }),
    ),
);

if (process.env.TEAM_HOST_TEST_POSTGRES_PORT !== undefined) {
  it.live("rejects a receipt replaced on another connection after the retained scan", () =>
    withRecovery(
      Effect.gen(function* () {
        const fixture = yield* restore(true);
        yield* fixture.insertItem(independentItem(fixture.key));
        yield* fixture.writePlan();
        yield* fixture.recover("historical-admin");
        yield* fixture.recover("verified-member");
        yield* fixture.apply();
        const awaitingFinalLock = yield* Deferred.make<void>();
        const lock = yield* Deferred.make<void>();
        let acquisitions = 0;
        const exit = yield* asQuarantine(fixture.exit(), (statement) => {
          if (statement.compile()[0].includes("pg_advisory_xact_lock") && ++acquisitions === 2) {
            return Deferred.succeed(awaitingFinalLock, undefined).pipe(
              Effect.andThen(Deferred.await(lock)),
              Effect.as(statement),
            );
          }
          return Effect.succeed(statement);
        }).pipe(Effect.result, Effect.forkScoped);
        yield* Effect.raceFirst(
          Deferred.await(awaitingFinalLock),
          Fiber.join(exit).pipe(
            Effect.andThen(Effect.die("Exit did not reach its final transaction.")),
          ),
        );
        yield* Effect.gen(function* () {
          yield* fixture.recover("verified-member");
          yield* fixture.apply();
        }).pipe(Effect.ensuring(Deferred.succeed(lock, undefined)));
        const result = yield* Fiber.join(exit);
        expect(Result.isFailure(result) && result.failure.message).toMatch(/receipt changed/u);
        expect(yield* fixture.lifecycle).toEqual([
          { lifecycle: "recovery", authority_mode: "disabled" },
        ]);
        yield* asQuarantine(fixture.exit());
        expect(yield* fixture.lifecycle).toEqual([
          { lifecycle: "ready", authority_mode: "disabled" },
        ]);
      }),
    ),
  );
}
