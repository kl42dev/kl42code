import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import * as Vault from "./wsConnectVault.ts";

const actorId = "00000000-0000-4000-8000-000000000001";
const spaceId = "00000000-0000-4000-8000-000000000002";
const itemId = "00000000-0000-4000-8000-000000000003";
const timestamp = "2024-02-29T01:02:03.123456Z";

const create = {
  space: { kind: "private" },
  itemId,
  kind: "note",
  title: "Test item",
  fields: [{ label: "Value", type: "text", value: "  synthetic\nvalue  " }],
};
const decodeCreate = (value: unknown) =>
  Schema.decodeUnknownOption(Vault.WsConnectVaultCreateItem, { onExcessProperty: "error" })(value);
const decodeEdit = (value: unknown) =>
  Schema.decodeUnknownOption(Vault.WsConnectVaultEditItem, { onExcessProperty: "error" })(value);

describe("Vault wire bounds", () => {
  it("preserves whitespace and checks canonical UUIDs, UTF-8 bytes and strict nested members", () => {
    expect(Option.getOrUndefined(decodeCreate(create))).toEqual(create);
    for (const input of [
      { ...create, itemId: "00000000-0000-1000-8000-000000000003" },
      { ...create, itemId: "00000000-0000-4000-A000-000000000003" },
      { ...create, space: { kind: "private", teamId: spaceId } },
      { ...create, title: "é".repeat(65) },
      { ...create, title: "\ud800" },
      { ...create, fields: [{ ...create.fields[0], id: "f_1" }] },
      { ...create, fields: [{ ...create.fields[0], value: "é".repeat(2049) }] },
      { ...create, fields: [] },
      { ...create, fields: Array.from({ length: 17 }, () => create.fields[0]) },
    ]) {
      expect(Option.isNone(decodeCreate(input))).toBe(true);
    }
  });

  it("rejects escaping that overflows either encoded envelope component", () => {
    const field = { label: "\u0001".repeat(64), type: "text", value: "ok" };
    const fields = Array.from({ length: 16 }, () => field);
    expect(Option.isSome(decodeCreate({ ...create, fields }))).toBe(true);
    expect(
      Option.isNone(
        decodeCreate({ ...create, fields, tags: fields.map(() => "\u0001".repeat(32)) }),
      ),
    ).toBe(true);
    expect(
      Option.isNone(
        decodeCreate({
          ...create,
          fields: fields.map((entry) => ({ ...entry, value: "\u0001".repeat(4096) })),
        }),
      ),
    ).toBe(true);
    expect(
      Option.isNone(
        decodeEdit({
          expectedVersion: 1,
          title: "Item",
          tags: [],
          fields: fields.map((_, index) => ({
            op: "replace",
            id: `f_${index + 1}`,
            label: "Label",
            value: "\u0001".repeat(4096),
          })),
        }),
      ),
    ).toBe(true);
  });

  it("bounds Item versions and field IDs and seals the error vocabulary", () => {
    const version = Schema.is(Vault.WsConnectVaultVersion);
    const field = Schema.is(Vault.WsConnectVaultFieldId);
    expect([0, 1, 2_147_483_647, 2_147_483_648, 1.5].map(version)).toEqual([
      false,
      true,
      true,
      false,
      false,
    ]);
    expect(["f_01", "f_1", "f_9007199254740991", "f_9007199254740992", "f_1\n"].map(field)).toEqual(
      [false, true, true, false, false],
    );
    const decodeError = Schema.decodeUnknownOption(Vault.WsConnectVaultError, {
      onExcessProperty: "error",
    });
    expect(Option.isSome(decodeError({ code: "request_too_large" }))).toBe(true);
    expect(Option.isSome(decodeError({ code: "internal_error" }))).toBe(true);
    expect(Option.isNone(decodeError({ code: "internal_error", detail: "private" }))).toBe(true);
  });
});

describe("Vault keyset cursors", () => {
  it("preserves six fractional digits and refuses noncanonical and invalid input", () => {
    const coordinates = [actorId, spaceId, false, timestamp, itemId] as const;
    const cursor = Vault.encodeVaultCursor(coordinates);
    expect(Vault.decodeVaultCursor(Vault.WsConnectVaultItemsCursor, cursor)).toEqual(coordinates);
    for (const malformed of [
      cursor + "=",
      "A".repeat(257),
      Vault.encodeVaultCursor([...coordinates.slice(0, 3), "2023-02-29T01:02:03.123456Z", itemId]),
      Vault.encodeVaultCursor([...coordinates.slice(0, 3), "2024-02-29T01:02:03.123Z", itemId]),
      Vault.encodeVaultCursor([...coordinates, itemId]),
      btoa(JSON.stringify(coordinates) + " ").replace(/=+$/u, ""),
    ]) {
      expect(Vault.decodeVaultCursor(Vault.WsConnectVaultItemsCursor, malformed)).toBeUndefined();
    }
  });

  it("distinguishes all cursor arities and checks signed bigint event IDs", () => {
    const encode = Vault.encodeVaultCursor;
    expect(
      Vault.decodeVaultCursor(Vault.WsConnectVaultSpaceCursor, encode([actorId, null])),
    ).toEqual([actorId, null]);
    const valid = ["installation", actorId, null, "9223372036854775807"] as const;
    expect(Vault.decodeVaultCursor(Vault.WsConnectVaultAuditCursor, encode(valid))).toEqual(valid);
    for (const candidate of [
      ["installation", actorId, spaceId, "1"],
      ["private", actorId, null, "1"],
      ["team", actorId, spaceId, "01"],
      ["team", actorId, spaceId, "9223372036854775808"],
    ]) {
      expect(
        Vault.decodeVaultCursor(Vault.WsConnectVaultAuditCursor, encode(candidate)),
      ).toBeUndefined();
    }
  });
});
