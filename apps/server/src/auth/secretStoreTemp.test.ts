import { expect, it } from "@effect/vitest";

import { matchesStoreWrite, ownsSecretStoreTemp, RECORD_TEMP_NAME } from "./secretStoreTemp.ts";

const marker = "secret-store-layout.json.next";
const record = ".record.11111111-2222-4333-8444-555555555555.tmp";
const correct = { isFile: () => true, mode: 0o100600n, uid: 501n, nlink: 1n };

it.each([
  ["empty marker", marker, marker, {}, "", "{fixture}\n", true],
  ["partial marker", marker, marker, {}, "{fixt", "{fixture}\n", true],
  ["complete unpublished marker", marker, marker, {}, "{fixture}\n", "{fixture}\n", true],
  ["partial record", record, RECORD_TEMP_NAME, {}, "T3SR", "T3SR\x02", true],
  ["foreign bytes", record, RECORD_TEMP_NAME, {}, "T3SX", "T3SR\x02", false],
  ["extra bytes", marker, marker, {}, "{fixture}\n!", "{fixture}\n", false],
  ["wrong mode", marker, marker, { mode: 0o100644n }, "", "{fixture}\n", false],
  ["wrong owner", marker, marker, { uid: 502n }, "", "{fixture}\n", false],
  ["two links", record, RECORD_TEMP_NAME, { nlink: 2n }, "", "T3SR\x02", false],
  ["non-file", marker, marker, { isFile: () => false }, "", "{fixture}\n", false],
  ["wrong spelling", marker.toUpperCase(), marker, {}, "", "{fixture}\n", false],
  ["non-v4 name", record.replace("4333", "1333"), RECORD_TEMP_NAME, {}, "", "T3SR\x02", false],
] as const)("proves or preserves %s", (_case, name, grammar, stat, bytes, writer, owned) => {
  expect(
    ownsSecretStoreTemp(name, grammar, { ...correct, ...stat }, 501n, () =>
      matchesStoreWrite(Buffer.from(bytes), Buffer.from(writer)),
    ),
  ).toBe(owned);
});
