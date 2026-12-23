import { expect, it } from "@effect/vitest";

import { isPrivateFile, markerTempMeaning, recordTempMeaning } from "./secretStoreEntries.ts";

const record = ".record.11111111-2222-4333-8444-555555555555.tmp";
const keyId = "01234567-89ab-4cde-8123-456789abcdef";
const stat = { mode: 0o100600n, uid: 501n, nlink: 1n, size: 9n, dev: 1n, ino: 2n };
const file = { kind: "file", exactName: true, stat } as const;

it.each([
  ["partial record", record, file, "T3SR", "owned"],
  ["foreign bytes", record, file, "T3SX", "foreign"],
  ["wrong mode", record, { ...file, stat: { ...stat, mode: 0o100644n } }, "", "foreign"],
  ["wrong owner", record, { ...file, stat: { ...stat, uid: 502n } }, "", "foreign"],
  ["two links", record, { ...file, stat: { ...stat, nlink: 2n } }, "", "foreign"],
  ["non-file", record, { ...file, kind: "other" }, "", "foreign"],
  ["wrong spelling", record, { ...file, exactName: false }, "", "foreign"],
  ["scratch absent at open", record, { kind: "absent" }, null, undefined],
  ["non-v4 name", record.replace("4333", "1333"), file, "", "foreign"],
] as const)("proves or preserves %s", (_case, name, entry, bytes, expected) => {
  expect(
    recordTempMeaning(name, entry, bytes === null ? null : Buffer.from(bytes), 501n, keyId),
  ).toBe(expected);
});

const firstPrepare = `{"version":1,"phase":"upgrade_prepare","operationId":"11111111-2222-4333-8444-555555555555","keyId":"${keyId}"}\n`;

it.each([
  ["empty marker", "", "owned"],
  ["partial marker", firstPrepare.slice(0, -4), "owned"],
  ["complete unpublished marker", firstPrepare, "owned"],
  ["extra bytes", firstPrepare + "!", "foreign"],
] as const)("proves or preserves %s", (_case, bytes, expected) => {
  expect(isPrivateFile(file, 501n)).toBe(true);
  expect(
    markerTempMeaning(Buffer.from(bytes), {
      action: "legacy",
      journal: undefined,
      keyId,
      keyFile: undefined,
      operation: undefined,
      rootPresent: false,
      legacy: undefined,
      sealed: undefined,
      v1Next: undefined,
      v2Next: undefined,
      fence: undefined,
      fenceStage: undefined,
      retiree: undefined,
      retireeHasRecords: false,
    }).kind,
  ).toBe(expected);
});

it("accepts 0700 only when liveFence is enabled", () => {
  const mode = (bits: bigint) => ({ ...file, stat: { ...stat, mode: 0o100000n | bits } });
  expect(isPrivateFile(mode(0o600n), 501n)).toBe(true);
  expect(isPrivateFile(mode(0o700n), 501n)).toBe(false);
  expect(isPrivateFile(mode(0o700n), 501n, 1n, true)).toBe(true);
  expect(isPrivateFile(mode(0o644n), 501n, 1n, true)).toBe(false);
  expect(isPrivateFile(mode(0o750n), 501n, 1n, true)).toBe(false);
});
