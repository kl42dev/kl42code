import { describe, expect, it } from "@effect/vitest";
import {
  encodeVaultCursor,
  type WsConnectVaultCreateItem,
} from "@t3tools/contracts/wsConnectVault";
import { vi } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Statement from "effect/sql/Statement";
import * as NetAddress from "effect/net/NetAddress";

import * as RelayDb from "../db.ts";
import * as Database from "./Database.ts";
import * as LocalAuth from "./LocalAuth.ts";
import * as Teams from "./Teams.ts";
import { activateTestUser } from "./testAccounts.ts";
import { layerNativeTeamDatabase, layerTestDatabase } from "./testDatabase.ts";
import { decideVaultTransport, type VaultTransportInput } from "./VaultApi.ts";
import { appendInstallationEvent } from "./VaultAudit.ts";
import { generateVaultKey, sealVaultCanary } from "./vaultCrypto.ts";
import * as VaultCrypto from "./vaultCrypto.ts";
import { makeVaultService } from "./VaultService.ts";
import * as VaultState from "./VaultState.ts";

const origin = "https://vault.example.test";
const otherOrigin = "https://other.example.test";
const proxy = NetAddress.ipFromStringUnsafe("127.0.0.1");
const forwarded = ["x-forwarded-proto", "https"];
const browser = [...forwarded, "Origin", origin];
const preflight = [...browser, "Access-Control-Request-Method", "PATCH"];
const baseline = {
  rawHeaders: browser,
  peer: "127.0.0.1",
  trustedProxy: proxy,
  allowedOrigins: [origin],
  method: "GET",
} satisfies VaultTransportInput;

describe("Vault transport admission", () => {
  it.each([
    ["no socket source", { rawHeaders: undefined }, "vault_unavailable"],
    ["missing actual peer", { peer: undefined }, "vault_unavailable"],
    ["absent trusted proxy", { trustedProxy: undefined }, "vault_unavailable"],
    ["invalid actual peer", { peer: "localhost" }, "vault_unavailable"],
    [
      "untrusted peer with spoofed headers",
      {
        peer: "127.0.0.2",
        rawHeaders: [...browser, "x-real-ip", "127.0.0.1", "forwarded", "proto=https"],
      },
      "vault_unavailable",
    ],
    ["missing protocol", { rawHeaders: ["Origin", origin] }, "vault_unavailable"],
    ["insecure protocol", { rawHeaders: ["x-forwarded-proto", "http"] }, "vault_unavailable"],
    ["non-exact protocol", { rawHeaders: ["x-forwarded-proto", "HTTPS"] }, "vault_unavailable"],
    [
      "combined protocol",
      { rawHeaders: ["x-forwarded-proto", "https, https"] },
      "vault_unavailable",
    ],
    [
      "duplicate mixed-case protocol",
      { rawHeaders: [...browser, "X-Forwarded-Proto", "https"] },
      "vault_unavailable",
    ],
    ["invalid raw pairs", { rawHeaders: [...browser, "Origin"] }, "vault_unavailable"],
    ["denied origin", { rawHeaders: [...forwarded, "origin", otherOrigin] }, "forbidden"],
    ["repeated origin", { rawHeaders: [...browser, "origin", origin] }, "forbidden"],
    ["noncanonical origin", { rawHeaders: [...forwarded, "origin", origin + "/"] }, "forbidden"],
    [
      "untrusted installed app",
      { rawHeaders: [...forwarded, "Origin", "t3code://app"] },
      "forbidden",
    ],
    [
      "explicit installed app",
      { rawHeaders: [...forwarded, "Origin", "t3code://app"], installedAppOrigin: "t3code://app" },
      { kind: "serve", origin: "t3code://app", preflight: false },
    ],
    [
      "explicit kl42 installed app",
      {
        rawHeaders: [...forwarded, "Origin", "kl42code://app"],
        installedAppOrigin: "kl42code://app",
      },
      { kind: "serve", origin: "kl42code://app", preflight: false },
    ],
    [
      "other installed app",
      {
        rawHeaders: [...forwarded, "Origin", "kl42code://app"],
        installedAppOrigin: "t3code://app",
      },
      "forbidden",
    ],
    ["browser method", {}, { kind: "serve", origin, preflight: false }],
    [
      "numeric mapped peer",
      { peer: "::ffff:127.0.0.1" },
      { kind: "serve", origin, preflight: false },
    ],
    [
      "native method",
      { rawHeaders: forwarded },
      { kind: "serve", origin: undefined, preflight: false },
    ],
    [
      "OPTIONS without origin",
      { method: "OPTIONS", rawHeaders: [...forwarded, "Access-Control-Request-Method", "GET"] },
      "forbidden",
    ],
    [
      "OPTIONS denied origin",
      {
        method: "OPTIONS",
        rawHeaders: [...forwarded, "Origin", otherOrigin, "Access-Control-Request-Method", "GET"],
      },
      "forbidden",
    ],
    [
      "OPTIONS bad protocol",
      { method: "OPTIONS", rawHeaders: [...preflight, "X-Forwarded-Proto", "https"] },
      "vault_unavailable",
    ],
    ["OPTIONS missing request method", { method: "OPTIONS", rawHeaders: browser }, "forbidden"],
    [
      "OPTIONS unrecognized request method",
      { method: "OPTIONS", rawHeaders: [...browser, "Access-Control-Request-Method", "DELETE"] },
      "forbidden",
    ],
    [
      "OPTIONS repeat request method",
      { method: "OPTIONS", rawHeaders: [...preflight, "access-control-request-method", "PATCH"] },
      "forbidden",
    ],
    [
      "OPTIONS unknown requested header",
      {
        method: "OPTIONS",
        rawHeaders: [...preflight, "Access-Control-Request-Headers", "authorization, dpop"],
      },
      "forbidden",
    ],
    [
      "OPTIONS repeated header occurrence",
      {
        method: "OPTIONS",
        rawHeaders: [
          ...preflight,
          "Access-Control-Request-Headers",
          "authorization",
          "Access-Control-Request-Headers",
          "content-type",
        ],
      },
      "forbidden",
    ],
    [
      "OPTIONS valid headers",
      {
        method: "OPTIONS",
        rawHeaders: [...preflight, "Access-Control-Request-Headers", "Authorization, content-type"],
      },
      { kind: "serve", origin, preflight: "PATCH" },
    ],
    [
      "OPTIONS valid without requested headers",
      { method: "OPTIONS", rawHeaders: preflight },
      { kind: "serve", origin, preflight: "PATCH" },
    ],
    [
      "unsupported actual method",
      { method: "DELETE" },
      { kind: "serve", origin, preflight: false },
    ],
  ] satisfies ReadonlyArray<readonly [string, Partial<VaultTransportInput>, unknown]>)(
    "%s",
    (_scenario, input, expected) => {
      expect(decideVaultTransport({ ...baseline, ...input })).toEqual(
        typeof expected === "string"
          ? { kind: "deny", code: expected, origin: undefined }
          : expected,
      );
    },
  );
});

const native = process.env.TEAM_HOST_TEST_POSTGRES_PORT !== undefined;
const fixture = Teams.layer.pipe(
  Layer.provideMerge(LocalAuth.layer),
  Layer.provideMerge(native ? layerNativeTeamDatabase : layerTestDatabase),
);
const databaseTest = native ? it.live : it.effect;
const withDatabase = Effect.provide(fixture);
const keyId = "00000000-0000-4000-8000-000000000010";
const primaryId = "00000000-0000-4000-8000-000000000011";
const secondaryId = "00000000-0000-4000-8000-000000000012";
const thirdId = "00000000-0000-4000-8000-000000000013";
const previousIncarnation = "00000000-0000-4000-8000-000000000014";
const syntheticValue = "  fixture-only vault value\n  ";
const password = Redacted.make("fixture passphrase");
const createInput = {
  space: { kind: "private" },
  itemId: primaryId,
  kind: "note",
  title: "Test note",
  fields: [{ label: "Field", type: "password", value: syntheticValue }],
} satisfies WsConnectVaultCreateItem;
const teamInput = { name: "Test Team" };

const makeFixture = Effect.fn("VaultActionTest.fixture")(function* () {
  const db = yield* RelayDb.RelayDb;
  const auth = yield* LocalAuth.LocalAuth;
  const teams = yield* Teams.Teams;
  yield* Database.migrate;
  const key = generateVaultKey();
  yield* VaultState.withLockedState("update", () =>
    VaultState.activateFirstKey(sealVaultCanary(keyId, key)),
  );
  yield* auth.bootstrapAdmin({ username: "test-admin", password });
  const admin = yield* auth.login({ username: "test-admin", password });
  const member = yield* activateTestUser(auth, admin.accessToken, {
    username: "test-member",
    password,
  });
  const admit = (userId: string) => db.$client`
    INSERT INTO ws_vault_accounts (user_id, admitted_incarnation)
    SELECT ${userId}, restore_incarnation FROM ws_vault_state
    ON CONFLICT (user_id) DO UPDATE SET admitted_incarnation = EXCLUDED.admitted_incarnation
  `;
  yield* admit(admin.account.userId);
  const service = yield* makeVaultService({
    authority: { selectMode: () => "exception" },
    ring: { generation: 1n, activeKeyId: keyId, keys: new Map([[keyId, key]]) },
  });
  return { db, auth, teams, admin, member, admit, service };
});

const privateSpaceId = (db: RelayDb.RelayDb["Service"], userId: string) =>
  db.$client<{
    space_id: string;
  }>`SELECT space_id FROM ws_vault_spaces WHERE owner_user_id = ${userId}`.pipe(
    Effect.map((rows) => rows[0]!.space_id),
  );

databaseTest(
  "checks current admission, tenant ownership and independent installation and Team roles",
  () =>
    Effect.gen(function* () {
      const { db, auth, teams, admin, member, admit, service } = yield* makeFixture();
      const adminToken = admin.accessToken;
      const memberToken = member.accessToken;
      expect(yield* service.execute(memberToken, { action: "status" })).toEqual({
        mode: "exception",
        admitted: false,
      });
      expect(
        yield* Effect.result(service.execute(memberToken, { action: "list_spaces", query: {} })),
      ).toMatchObject({
        failure: { code: "vault_not_admitted" },
      });
      yield* db.$client`INSERT INTO ws_vault_accounts (user_id, admitted_incarnation)
      VALUES (${member.account.userId}, ${previousIncarnation})`;
      expect(yield* service.execute(memberToken, { action: "status" })).toEqual({
        mode: "exception",
        admitted: false,
      });
      yield* admit(member.account.userId);
      expect(yield* service.execute(memberToken, { action: "status" })).toEqual({
        mode: "exception",
        admitted: true,
      });

      const team = yield* teams.createTeam(adminToken, teamInput);
      yield* teams.putMember(adminToken, team.id, member.account.userId, { role: "member" });
      yield* service.execute(adminToken, { action: "create", input: createInput });
      const adminSpaceId = yield* privateSpaceId(db, admin.account.userId);
      expect(
        yield* Effect.result(
          service.execute(memberToken, {
            action: "get_item",
            spaceId: adminSpaceId,
            itemId: primaryId,
          }),
        ),
      ).toMatchObject({
        failure: { code: "not_found" },
      });
      expect(
        yield* Effect.result(
          service.execute(memberToken, { action: "create", input: createInput }),
        ),
      ).toMatchObject({
        failure: { code: "item_exists" },
      });
      expect(
        yield* db.$client`SELECT space_id FROM ws_vault_spaces WHERE owner_user_id = ${member.account.userId}`,
      ).toEqual([]);

      const first = yield* service.execute(memberToken, {
        action: "list_spaces",
        query: { limit: 1 },
      });
      expect(first).toMatchObject({
        spaces: [{ kind: "private", spaceId: null }],
        nextCursor: encodeVaultCursor([member.account.userId, null]),
      });
      const cursor = encodeVaultCursor([member.account.userId, null]);
      expect(
        yield* service.execute(memberToken, { action: "list_spaces", query: { cursor } }),
      ).toMatchObject({
        spaces: expect.arrayContaining([{ kind: "team", teamId: team.id, spaceId: null }]),
      });
      const continuation = yield* service.execute(memberToken, {
        action: "list_spaces",
        query: { cursor },
      });
      expect(JSON.stringify(continuation).includes('"private"')).toBe(false);
      expect(
        yield* Effect.result(
          service.execute(adminToken, { action: "list_spaces", query: { cursor } }),
        ),
      ).toMatchObject({
        failure: { code: "invalid_input" },
      });

      yield* service.execute(memberToken, {
        action: "create",
        input: {
          ...createInput,
          itemId: secondaryId,
          space: { kind: "team", teamId: team.id },
        },
      });
      const [teamSpace] = yield* db.$client<{
        space_id: string;
      }>`SELECT space_id FROM ws_vault_spaces WHERE team_id = ${team.id}`;
      const spaceId = teamSpace!.space_id;
      const reveal = {
        action: "reveal",
        spaceId,
        itemId: secondaryId,
        input: { expectedVersion: 1, fieldId: "f_1" },
      } as const;
      const revealed = yield* service.execute(memberToken, reveal);
      expect(
        revealed !== undefined && "value" in revealed && revealed.value === syntheticValue,
      ).toBe(true);
      expect(
        yield* Effect.result(
          service.execute(memberToken, { action: "read_audit", spaceId, query: {} }),
        ),
      ).toMatchObject({
        failure: { code: "forbidden" },
      });
      expect(
        yield* Effect.result(
          service.execute(memberToken, {
            action: "purge",
            spaceId,
            itemId: secondaryId,
            input: { expectedVersion: 1 },
          }),
        ),
      ).toMatchObject({
        failure: { code: "forbidden" },
      });
      expect(
        yield* service.execute(adminToken, { action: "read_audit", spaceId, query: {} }),
      ).toMatchObject({
        events: [
          { action: "reveal", itemId: secondaryId },
          { action: "create", itemId: secondaryId },
        ],
      });
      const foreignAuditCursor = encodeVaultCursor([
        "team",
        admin.account.userId,
        adminSpaceId,
        "2",
      ]);
      expect(
        yield* Effect.result(
          service.execute(adminToken, {
            action: "read_audit",
            spaceId,
            query: { cursor: foreignAuditCursor },
          }),
        ),
      ).toMatchObject({
        failure: { code: "invalid_input" },
      });
      yield* appendInstallationEvent({
        action: "team_recover",
        teamId: team.id,
        operatorLabel: "fixture operator",
        subjectUserId: member.account.userId,
      });
      const installationAudit = yield* service.execute(adminToken, {
        action: "read_installation_audit",
        query: {},
      });
      expect(installationAudit).toMatchObject({
        events: [
          {
            action: "team_recover",
            operatorLabel: "fixture operator",
            subjectUserId: member.account.userId,
          },
        ],
      });
      expect(JSON.stringify(installationAudit).includes(secondaryId)).toBe(false);
      expect(JSON.stringify(installationAudit).includes(team.id)).toBe(false);
      expect(
        yield* Effect.result(
          service.execute(memberToken, { action: "read_installation_audit", query: {} }),
        ),
      ).toMatchObject({
        failure: { code: "forbidden" },
      });

      yield* teams.setArchived(adminToken, team.id, true);
      expect(yield* Effect.result(service.execute(memberToken, reveal))).toMatchObject({
        failure: { code: "not_found" },
      });
      yield* teams.setArchived(adminToken, team.id, false);
      yield* teams.removeMember(adminToken, team.id, member.account.userId);
      expect(yield* Effect.result(service.execute(memberToken, reveal))).toMatchObject({
        failure: { code: "not_found" },
      });
      yield* auth.setUserStatus(adminToken, member.account.userId, false);
      expect(
        yield* Effect.result(service.execute(memberToken, { action: "status" })),
      ).toMatchObject({ failure: { code: "invalid_session" } });
    }).pipe(Effect.scoped, withDatabase),
);

databaseTest(
  "pages metadata at full precision and preserves envelope, CAS and tombstone semantics",
  () =>
    Effect.gen(function* () {
      const { db, admin, service } = yield* makeFixture();
      const token = admin.accessToken;
      const created = yield* service.execute(token, { action: "create", input: createInput });
      const spaceId = yield* privateSpaceId(db, admin.account.userId);
      expect(JSON.stringify(created).includes(syntheticValue)).toBe(false);
      for (const id of [secondaryId, thirdId]) {
        yield* service.execute(token, { action: "create", input: { ...createInput, itemId: id } });
      }
      yield* db.$client`
      UPDATE ws_vault_items SET updated_at =
        CASE WHEN item_id = ${primaryId} THEN '2024-02-29T01:02:03.123456Z'::timestamptz
        WHEN item_id = ${secondaryId} THEN '2024-02-29T01:02:03.123456Z'::timestamptz
        ELSE '2024-02-29T01:02:03.123455Z'::timestamptz END
    `;
      let cursor: string | undefined;
      for (const itemId of [secondaryId, primaryId, thirdId]) {
        const result = yield* service.execute(token, {
          action: "list_items",
          spaceId,
          query: { limit: 1, ...(cursor === undefined ? {} : { cursor }) },
        });
        if (result === undefined || !("items" in result))
          return yield* Effect.die("Expected a Vault item page");
        expect(result.items.map((item) => item.itemId)).toEqual([itemId]);
        expect(result.items[0]?.updatedAt).toBe(
          itemId === thirdId ? "2024-02-29T01:02:03.123455Z" : "2024-02-29T01:02:03.123456Z",
        );
        cursor = result.nextCursor;
      }
      expect(cursor).toBeUndefined();
      const wrongActor = encodeVaultCursor([
        previousIncarnation,
        spaceId,
        false,
        "2024-02-29T01:02:03.123456Z",
        thirdId,
      ]);
      expect(
        yield* Effect.result(
          service.execute(token, { action: "list_items", spaceId, query: { cursor: wrongActor } }),
        ),
      ).toMatchObject({
        failure: { code: "invalid_input" },
      });
      const wrongArchive = encodeVaultCursor([
        admin.account.userId,
        spaceId,
        true,
        "2024-02-29T01:02:03.123456Z",
        thirdId,
      ]);
      expect(
        yield* Effect.result(
          service.execute(token, {
            action: "list_items",
            spaceId,
            query: { cursor: wrongArchive },
          }),
        ),
      ).toMatchObject({
        failure: { code: "invalid_input" },
      });

      const envelope = () =>
        db.$client`SELECT encode(wrapped_dek, 'hex') AS dek, encode(meta_nonce, 'hex') AS meta_nonce, encode(value_nonce, 'hex') AS value_nonce FROM ws_vault_items WHERE item_id = ${primaryId}`;
      const before = yield* envelope();
      const item = { spaceId, itemId: primaryId };
      const edit = {
        action: "edit",
        ...item,
        input: {
          expectedVersion: 1,
          title: "Renamed",
          tags: [],
          fields: [
            { op: "keep", id: "f_1", label: "Kept" },
            { op: "new", type: "text", label: "New", value: "fixture only" },
          ],
        },
      } as const;
      expect(yield* service.execute(token, edit)).toMatchObject({
        version: 2,
        fields: [
          { id: "f_1", label: "Kept", type: "password" },
          { id: "f_2", label: "New", type: "text" },
        ],
      });
      const edited = yield* envelope();
      expect(edited[0]?.dek === before[0]?.dek).toBe(false);
      expect(edited[0]?.value_nonce === before[0]?.value_nonce).toBe(false);
      expect(yield* Effect.result(service.execute(token, edit))).toMatchObject({
        failure: { code: "version_conflict" },
      });
      const archive = {
        action: "set_archive",
        ...item,
        input: { expectedVersion: 2, action: "archive" },
      } as const;
      expect(yield* service.execute(token, archive)).toMatchObject({
        version: 3,
        archivedAt: expect.stringMatching(/\.\d{6}Z$/u),
      });
      expect((yield* envelope())[0]?.dek === edited[0]?.dek).toBe(false);
      const reveal = {
        action: "reveal",
        ...item,
        input: { expectedVersion: 3, fieldId: "f_1" },
      } as const;
      expect(yield* Effect.result(service.execute(token, reveal))).toMatchObject({
        failure: { code: "invalid_state" },
      });
      expect(
        yield* service.execute(token, {
          action: "set_archive",
          ...item,
          input: { expectedVersion: 3, action: "restore" },
        }),
      ).toMatchObject({ version: 4, archivedAt: null });

      yield* db.$client`UPDATE ws_vault_items SET value_ciphertext = decode(repeat('00', 32), 'hex') WHERE item_id = ${primaryId}`;
      expect(yield* service.execute(token, { action: "get_item", ...item })).toMatchObject({
        version: 4,
        title: "Renamed",
      });
      expect(
        yield* Effect.result(
          service.execute(token, { ...reveal, input: { ...reveal.input, expectedVersion: 4 } }),
        ),
      ).toMatchObject({
        failure: { code: "vault_unavailable" },
      });
      const purge = { action: "purge", ...item, input: { expectedVersion: 4 } } as const;
      expect(yield* Effect.result(service.execute(token, purge))).toMatchObject({
        failure: { code: "invalid_state" },
      });
      yield* service.execute(token, {
        action: "set_archive",
        ...item,
        itemId: secondaryId,
        input: { expectedVersion: 1, action: "archive" },
      });
      expect(
        yield* service.execute(token, {
          ...purge,
          itemId: secondaryId,
          input: { expectedVersion: 2 },
        }),
      ).toBeUndefined();
      expect(
        yield* Effect.result(
          service.execute(token, {
            action: "create",
            input: { ...createInput, itemId: secondaryId },
          }),
        ),
      ).toMatchObject({
        failure: { code: "item_exists" },
      });
      expect(
        yield* Effect.result(
          service.execute(token, { action: "get_item", ...item, itemId: secondaryId }),
        ),
      ).toMatchObject({
        failure: { code: "not_found" },
      });
      const audit = yield* service.execute(token, { action: "read_audit", spaceId, query: {} });
      expect(audit).toMatchObject({
        events: expect.arrayContaining([
          {
            id: expect.any(String),
            time: expect.any(String),
            action: "delete",
            actorUserId: admin.account.userId,
            itemId: secondaryId,
            version: 2,
          },
        ]),
      });
      expect(JSON.stringify(audit).includes(syntheticValue)).toBe(false);
    }).pipe(Effect.scoped, withDatabase),
);

databaseTest("validates direct request bounds without opening a session transaction", () =>
  Effect.gen(function* () {
    const { admin, service } = yield* makeFixture();
    const statements: Array<string> = [];
    const result = yield* service
      .execute(admin.accessToken, {
        action: "create",
        input: { ...createInput, fields: [{ ...createInput.fields[0]!, value: "é".repeat(2049) }] },
      })
      .pipe(
        Effect.result,
        Effect.provideService(Statement.CurrentTransformer, (statement) =>
          Effect.sync(() => {
            statements.push(statement.compile()[0]);
            return statement;
          }),
        ),
      );
    expect(result).toMatchObject({ failure: { code: "invalid_input" } });
    expect(statements).toEqual([]);
  }).pipe(Effect.scoped, withDatabase),
);

const atStatement = Effect.fn("VaultActionTest.atStatement")(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  match: (statement: string) => boolean,
) {
  const reached = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const fiber = yield* effect.pipe(
    Effect.provideService(Statement.CurrentTransformer, (statement) =>
      match(statement.compile()[0])
        ? Deferred.succeed(reached, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(statement),
          )
        : Effect.succeed(statement),
    ),
    Effect.forkScoped,
  );
  yield* Effect.raceFirst(
    Deferred.await(reached),
    Fiber.join(fiber).pipe(
      Effect.andThen(Effect.die("Action ended before it reached the SQL gate")),
    ),
  );
  return { release: Deferred.succeed(release, undefined), done: Fiber.join(fiber) };
});

const vaultAuditInsert = (statement: string) =>
  statement.startsWith('insert into "ws_vault_audit_events"');

if (native) {
  it.live("serializes concurrent duplicate creates and rolls back the losing lazy space", () =>
    Effect.gen(function* () {
      const { db, admin, member, admit, service } = yield* makeFixture();
      yield* admit(member.account.userId);
      const create = { action: "create", input: createInput } as const;
      const winner = yield* atStatement(
        service.execute(admin.accessToken, create),
        vaultAuditInsert,
      );
      const loser = yield* atStatement(
        Effect.result(service.execute(member.accessToken, create)),
        (statement) => statement.startsWith('insert into "ws_vault_item_ids"'),
      );
      yield* loser.release;
      yield* winner.release;
      expect(yield* winner.done).toMatchObject({ itemId: primaryId, version: 1 });
      expect(yield* loser.done).toMatchObject({ failure: { code: "item_exists" } });
      expect(yield* db.$client`SELECT count(*)::int AS count FROM ws_vault_spaces`).toEqual([
        { count: 1 },
      ]);
      expect(yield* db.$client`SELECT action FROM ws_vault_audit_events`).toEqual([
        { action: "create" },
      ]);
    }).pipe(Effect.scoped, withDatabase),
  );

  it.live("rechecks a member after the bearer precheck when removal holds the account lock", () =>
    Effect.gen(function* () {
      const { db, auth, teams, admin, member, admit, service } = yield* makeFixture();
      yield* admit(member.account.userId);
      const team = yield* teams.createTeam(admin.accessToken, teamInput);
      yield* teams.putMember(admin.accessToken, team.id, member.account.userId, {
        role: "member",
      });
      yield* service.execute(member.accessToken, {
        action: "create",
        input: { ...createInput, space: { kind: "team", teamId: team.id } },
      });
      const [space] = yield* db.$client<{
        space_id: string;
      }>`SELECT space_id FROM ws_vault_spaces WHERE team_id = ${team.id}`;
      yield* auth.session(member.accessToken);
      const removal = yield* atStatement(
        teams.removeMember(admin.accessToken, team.id, member.account.userId),
        (statement) => statement.startsWith('insert into "ws_connect_audit_events"'),
      );
      const reveal = yield* atStatement(
        Effect.result(
          service.execute(member.accessToken, {
            action: "reveal",
            spaceId: space!.space_id,
            itemId: primaryId,
            input: { expectedVersion: 1, fieldId: "f_1" },
          }),
        ),
        (statement) =>
          statement.includes('from "ws_connect_users"') && statement.endsWith("for share"),
      );
      yield* reveal.release;
      yield* removal.release;
      yield* removal.done;
      expect(yield* reveal.done).toMatchObject({ failure: { code: "not_found" } });
      expect(yield* db.$client`SELECT action FROM ws_vault_audit_events ORDER BY event_id`).toEqual(
        [{ action: "create" }],
      );
    }).pipe(Effect.scoped, withDatabase),
  );

  it.live("returns absence when a recovery fence wins against reveal", () =>
    Effect.gen(function* () {
      const { db, admin, service } = yield* makeFixture();
      const token = admin.accessToken;
      yield* service.execute(token, { action: "create", input: createInput });
      const spaceId = yield* privateSpaceId(db, admin.account.userId);
      const fence = yield* atStatement(
        VaultState.withLockedState(
          "update",
          () => db.$client`UPDATE ws_vault_state SET lifecycle = 'recovery'`,
        ),
        (statement) => statement.includes("UPDATE ws_vault_state"),
      );
      const reveal = yield* atStatement(
        Effect.result(
          service.execute(token, {
            action: "reveal",
            spaceId,
            itemId: primaryId,
            input: { expectedVersion: 1, fieldId: "f_1" },
          }),
        ),
        (statement) =>
          statement.includes('from "ws_vault_state"') && statement.endsWith("for share"),
      );
      yield* reveal.release;
      yield* fence.release;
      yield* fence.done;
      expect(yield* reveal.done).toMatchObject({ failure: { code: "not_found", absent: true } });
      expect(yield* db.$client`SELECT action FROM ws_vault_audit_events`).toEqual([
        { action: "create" },
      ]);
    }).pipe(Effect.scoped, withDatabase),
  );

  it.live("makes an edit waiting behind purge see scoped absence", () =>
    Effect.gen(function* () {
      const { db, admin, service } = yield* makeFixture();
      const token = admin.accessToken;
      yield* service.execute(token, { action: "create", input: createInput });
      const item = { spaceId: yield* privateSpaceId(db, admin.account.userId), itemId: primaryId };
      yield* service.execute(token, {
        action: "set_archive",
        ...item,
        input: { expectedVersion: 1, action: "archive" },
      });
      const purge = yield* atStatement(
        service.execute(token, { action: "purge", ...item, input: { expectedVersion: 2 } }),
        (statement) => statement.startsWith('delete from "ws_vault_items"'),
      );
      const edit = yield* atStatement(
        Effect.result(
          service.execute(token, {
            action: "edit",
            ...item,
            input: {
              expectedVersion: 2,
              title: "Stale edit",
              tags: [],
              fields: [{ op: "keep", id: "f_1", label: "Still there" }],
            },
          }),
        ),
        (statement) =>
          statement.includes('from "ws_vault_items"') && statement.endsWith("for update"),
      );
      yield* edit.release;
      yield* purge.release;
      expect(yield* purge.done).toBeUndefined();
      expect(yield* edit.done).toMatchObject({ failure: { code: "not_found" } });
      expect(yield* db.$client`SELECT action FROM ws_vault_audit_events ORDER BY event_id`).toEqual(
        [{ action: "create" }, { action: "archive" }, { action: "delete" }],
      );
    }).pipe(Effect.scoped, withDatabase),
  );

  it.live("withholds a reveal when its audit transaction fails at COMMIT", () =>
    Effect.gen(function* () {
      const { db, admin, service } = yield* makeFixture();
      yield* service.execute(admin.accessToken, { action: "create", input: createInput });
      const spaceId = yield* privateSpaceId(db, admin.account.userId);
      yield* db.$client`
        CREATE FUNCTION fixture_reject_reveal() RETURNS trigger LANGUAGE plpgsql
        AS $fixture$ BEGIN RAISE EXCEPTION 'fixture commit failure'; END; $fixture$
      `;
      yield* db.$client`
        CREATE CONSTRAINT TRIGGER fixture_abort_vault_reveal
        AFTER INSERT ON ws_vault_audit_events DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW WHEN (NEW.action = 'reveal') EXECUTE FUNCTION fixture_reject_reveal()
      `;
      const reveal = yield* Effect.exit(
        service.execute(admin.accessToken, {
          action: "reveal",
          spaceId,
          itemId: primaryId,
          input: { expectedVersion: 1, fieldId: "f_1" },
        }),
      );
      expect(Exit.isFailure(reveal)).toBe(true);
      expect(yield* db.$client`SELECT action FROM ws_vault_audit_events ORDER BY event_id`).toEqual(
        [{ action: "create" }],
      );
    }).pipe(Effect.scoped, withDatabase),
  );
}

databaseTest("decides lifecycle and key witness before credential refusal", () =>
  Effect.gen(function* () {
    const { db, service } = yield* makeFixture();
    const status = (token = Redacted.make("invalid")) =>
      Effect.result(service.execute(token, { action: "status" }));
    expect(yield* status()).toMatchObject({ failure: { code: "invalid_session" } });
    yield* db.$client`UPDATE ws_vault_state SET kek_generation = kek_generation + 1`;
    expect(yield* status()).toMatchObject({ failure: { code: "vault_unavailable" } });
    yield* db.$client`UPDATE ws_vault_state SET lifecycle = 'recovery'`;
    expect(yield* status()).toMatchObject({ failure: { code: "not_found", absent: true } });
  }).pipe(Effect.scoped, withDatabase),
);

databaseTest("matches absent and foreign scope statements without touching foreign locks", () =>
  Effect.gen(function* () {
    const { db, teams, admin, member, admit, service } = yield* makeFixture();
    const active = yield* teams.createTeam(admin.accessToken, { name: "Foreign active" });
    const archived = yield* teams.createTeam(admin.accessToken, { name: "Foreign archived" });
    yield* service.execute(admin.accessToken, { action: "create", input: createInput });
    const privateId = yield* privateSpaceId(db, admin.account.userId);
    yield* service.execute(admin.accessToken, {
      action: "create",
      input: { ...createInput, itemId: secondaryId, space: { kind: "team", teamId: active.id } },
    });
    yield* service.execute(admin.accessToken, {
      action: "create",
      input: { ...createInput, itemId: thirdId, space: { kind: "team", teamId: archived.id } },
    });
    yield* teams.setArchived(admin.accessToken, archived.id, true);
    const [activeSpace] = yield* db.$client<{
      space_id: string;
    }>`SELECT space_id FROM ws_vault_spaces WHERE team_id = ${active.id}`;
    const [archivedSpace] = yield* db.$client<{
      space_id: string;
    }>`SELECT space_id FROM ws_vault_spaces WHERE team_id = ${archived.id}`;
    const capture = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const statements: Array<string> = [];
        const result = yield* operation.pipe(
          Effect.result,
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.sync(() => {
              statements.push(statement.compile()[0]);
              return statement;
            }),
          ),
        );
        return { result, statements };
      });
    const get = (spaceId: string) =>
      service.execute(member.accessToken, { action: "get_item", spaceId, itemId: primaryId });
    const waiting = yield* capture(get(activeSpace!.space_id));
    expect(waiting.result).toMatchObject({ failure: { code: "vault_not_admitted" } });
    yield* admit(member.account.userId);
    const absent = yield* capture(get(previousIncarnation));
    for (const [label, spaceId] of [
      ["private", privateId],
      ["archived", archivedSpace!.space_id],
      ["active", activeSpace!.space_id],
    ] as const) {
      const probe = yield* capture(get(spaceId));
      expect(probe.result).toMatchObject({ failure: { code: "not_found" } });
      expect(probe.statements, label).toEqual(absent.statements);
    }
    const create = (teamId: string) =>
      service.execute(member.accessToken, {
        action: "create",
        input: { ...createInput, space: { kind: "team", teamId } },
      });
    const missingCreate = yield* capture(create(previousIncarnation));
    const foreignCreate = yield* capture(create(active.id));
    expect(foreignCreate.result).toMatchObject({ failure: { code: "not_found" } });
    expect(foreignCreate.statements).toEqual(missingCreate.statements);
    expect(waiting.statements).toEqual(absent.statements.slice(0, -1));
    expect(
      absent.statements.some((statement) => statement.includes('from "ws_connect_teams"')),
    ).toBe(false);
    expect(
      foreignCreate.statements.some((statement) => statement.includes('from "ws_connect_teams"')),
    ).toBe(false);

    if (native) {
      const rename = yield* atStatement(
        teams.rename(admin.accessToken, active.id, "Foreign renamed"),
        (statement) => statement.startsWith('insert into "ws_connect_audit_events"'),
      );
      const outsider = yield* capture(get(activeSpace!.space_id));
      expect(outsider.result).toMatchObject({ failure: { code: "not_found" } });
      yield* rename.release;
      yield* rename.done;
    }
  }).pipe(Effect.scoped, withDatabase),
);

databaseTest("leaves the envelope unopened on CAS and archive refusals", () =>
  Effect.gen(function* () {
    const { db, admin, service } = yield* makeFixture();
    const token = admin.accessToken;
    yield* service.execute(token, { action: "create", input: createInput });
    const target = { spaceId: yield* privateSpaceId(db, admin.account.userId), itemId: primaryId };
    using opener = vi.spyOn(VaultCrypto, "openVaultItem");
    expect(
      yield* Effect.result(
        service.execute(token, {
          action: "reveal",
          ...target,
          input: { expectedVersion: 2, fieldId: "f_1" },
        }),
      ),
    ).toMatchObject({ failure: { code: "version_conflict" } });
    expect(
      yield* Effect.result(
        service.execute(token, {
          action: "set_archive",
          ...target,
          input: { expectedVersion: 1, action: "restore" },
        }),
      ),
    ).toMatchObject({ failure: { code: "invalid_state" } });
    expect(opener).toHaveBeenCalledTimes(0);
  }).pipe(Effect.scoped, withDatabase),
);

databaseTest("locks Teams before their membership rows when listing spaces", () =>
  Effect.gen(function* () {
    const { teams, admin, service } = yield* makeFixture();
    const token = admin.accessToken;
    yield* teams.createTeam(token, { name: "Listed team" });
    const statements: Array<string> = [];
    yield* service.execute(token, { action: "list_spaces", query: {} }).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Effect.sync(() => {
          statements.push(statement.compile()[0]);
          return statement;
        }),
      ),
    );
    const teamLock = statements.findIndex((statement) =>
      statement.includes('from "ws_connect_teams"'),
    );
    const rosterLock = statements.findIndex(
      (statement) =>
        statement.includes('from "ws_connect_team_members"') &&
        !statement.includes('from "ws_connect_teams"') &&
        statement.endsWith("for share"),
    );
    expect(statements[teamLock]).toMatch(/for share of "ws_connect_teams"$/u);
    expect(rosterLock).toBeGreaterThan(teamLock);
  }).pipe(Effect.scoped, withDatabase),
);

databaseTest("refuses a cursor from another space of the same actor", () =>
  Effect.gen(function* () {
    const { db, teams, admin, service } = yield* makeFixture();
    const token = admin.accessToken;
    const team = yield* teams.createTeam(token, { name: "Team cursor scope" });
    yield* service.execute(token, { action: "create", input: createInput });
    yield* service.execute(token, {
      action: "create",
      input: {
        ...createInput,
        itemId: secondaryId,
        space: { kind: "team", teamId: team.id },
      },
    });
    const [teamSpace] = yield* db.$client<{
      space_id: string;
    }>`SELECT space_id FROM ws_vault_spaces WHERE team_id = ${team.id}`;
    const spaceId = yield* privateSpaceId(db, admin.account.userId);
    const cursor = encodeVaultCursor([
      admin.account.userId,
      teamSpace!.space_id,
      false,
      "2024-02-29T01:02:03.123456Z",
      secondaryId,
    ]);
    expect(
      yield* Effect.result(
        service.execute(token, { action: "list_items", spaceId, query: { cursor } }),
      ),
    ).toMatchObject({ failure: { code: "invalid_input" } });
  }).pipe(Effect.scoped, withDatabase),
);

databaseTest("refuses an authenticated metadata envelope with an invalid counter", () =>
  Effect.gen(function* () {
    const { db, admin, service } = yield* makeFixture();
    const token = admin.accessToken;
    yield* service.execute(token, {
      action: "create",
      input: { ...createInput, fields: [...createInput.fields, ...createInput.fields] },
    });
    const spaceId = yield* privateSpaceId(db, admin.account.userId);
    yield* db.$client`UPDATE ws_vault_items SET next_field_ordinal = 2 WHERE item_id = ${primaryId}`;
    const get = yield* Effect.result(
      service.execute(token, { action: "get_item", spaceId, itemId: primaryId }),
    );
    const list = yield* Effect.result(
      service.execute(token, { action: "list_items", spaceId, query: {} }),
    );
    expect(get).toMatchObject({ failure: { code: "vault_unavailable" } });
    expect(list).toMatchObject({ failure: { code: "vault_unavailable" } });
  }).pipe(Effect.scoped, withDatabase),
);
