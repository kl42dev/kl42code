// @effect-diagnostics nodeBuiltinImport:off - Independent Node AES-GCM decoder verifies the exact frame.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";

import {
  authenticateRecord,
  bufferRecordSource,
  manifestDigest,
  sealRecord,
  type HostRecordKey,
} from "./SecretStoreFormat.ts";

const makeKey = (): HostRecordKey => ({
  id: "01234567-89ab-4cde-8123-456789abcdef",
  bytes: NodeCrypto.randomBytes(32),
});

async function sealedRecord(key: HostRecordKey, name: string, value: Buffer) {
  const chunks: Buffer[] = [];
  await sealRecord(key, name, bufferRecordSource(value), async (bytes) => {
    chunks.push(Buffer.from(bytes));
  });
  return Buffer.concat(chunks);
}

describe("the host record envelope", () => {
  it("uses the exact header and canonical UTF-8 bytes as independently verified GCM AAD", async () => {
    const key = makeKey();
    const name = "e\u0301.bin";
    const value = Buffer.from([0, 0xff, 0x54]);
    const record = await sealedRecord(key, name, value);
    expect(record.subarray(0, 5)).toEqual(Buffer.from("T3SR\x02"));
    expect(record.subarray(5, 21).toString("hex")).toBe(key.id.replaceAll("-", ""));
    expect(record.readBigUInt64BE(33)).toBe(3n);
    expect(record.length).toBe(60);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(Buffer.byteLength(name));
    const cipher = NodeCrypto.createDecipheriv("aes-256-gcm", key.bytes, record.subarray(21, 33));
    cipher.setAAD(
      Buffer.concat([
        record.subarray(0, 41),
        Buffer.from("t3/server-secret-store/host/v2\0"),
        length,
        Buffer.from(name),
      ]),
    );
    cipher.setAuthTag(record.subarray(-16));
    expect(Buffer.concat([cipher.update(record.subarray(41, -16)), cipher.final()])).toEqual(value);
    const second = await sealedRecord(key, name, value);
    expect(second.subarray(21, 33).equals(record.subarray(21, 33))).toBe(false);
  });

  it.each([
    "wrong-key",
    "wrong-key-id",
    "aliased-name",
    "header-size",
    "tag",
    "ciphertext",
    "trailing",
    "truncated",
  ])("refuses %s as corruption", async (change) => {
    const key = makeKey();
    const name = "exact.bin";
    const record = await sealedRecord(key, name, NodeCrypto.randomBytes(20));
    let input = record;
    if (change === "header-size") record[40] = 0;
    if (change === "tag") record[record.length - 1]! ^= 1;
    if (change === "ciphertext") record[41]! ^= 1;
    if (change === "trailing") input = Buffer.concat([record, Buffer.alloc(1)]);
    if (change === "truncated") input = record.subarray(0, -1);
    let effectiveKey = key;
    if (change === "wrong-key") effectiveKey = { ...key, bytes: NodeCrypto.randomBytes(32) };
    if (change === "wrong-key-id")
      effectiveKey = { ...key, id: "fedcba98-7654-4cde-8123-456789abcdef" };
    await expect(
      authenticateRecord(
        effectiveKey,
        change === "aliased-name" ? "Exact.bin" : name,
        bufferRecordSource(input),
      ),
    ).rejects.toMatchObject({ _tag: "SecretStoreFormatError", reason: "record_corrupt" });
  });

  it("authenticates empty data and hashes a streamed header-looking binary verbatim", async () => {
    const key = makeKey();
    const binary = Buffer.alloc(2 * 1024 * 1024, 255);
    binary.write("T3SR\x02");
    const namesAndBytes = [
      ["z.bin", Buffer.alloc(0)],
      ["A.bin", binary],
    ] as const;
    const records = [];
    for (const [name, bytes] of namesAndBytes) {
      const record = await sealedRecord(key, name, bytes);
      records.push(await authenticateRecord(key, name, bufferRecordSource(record)));
    }
    const tuples = namesAndBytes
      .toReversed()
      .map(([name, bytes]) => [
        name,
        NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
        bytes.length,
      ]);
    const expected = NodeCrypto.createHash("sha256").update(JSON.stringify(tuples)).digest("hex");
    expect(manifestDigest(records)).toBe(`sha256:${expected}`);
  });
});
