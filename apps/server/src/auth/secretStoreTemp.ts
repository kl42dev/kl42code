export const KEY_FRAME_BYTES = 53;
export const KEY_MAGIC = Buffer.from("T3SK\x01");
export const KEY_DIRECTORY = "private-keys";
export const KEY_NAME = "server-secret-store-key.v1";
export const KEY_TEMP_NAME = ".server-secret-store-key.v1.next";
export const RECORD_MAGIC = Buffer.from("T3SR\x02");
export const RECORD_HEADER_BYTES = 41;
export const RECORD_TAG_BYTES = 16;
export const RECORD_TEMP_NAME =
  /^\.record\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;

type TempStat = {
  readonly isFile: () => boolean;
  readonly mode: bigint;
  readonly uid: bigint;
  readonly nlink: bigint;
};

export function ownsSecretStoreTemp(
  name: string,
  grammar: string | RegExp,
  stat: TempStat,
  uid: bigint | undefined,
  matchesBytes: () => boolean,
) {
  return (
    (typeof grammar === "string" ? name === grammar : grammar.test(name)) &&
    stat.isFile() &&
    stat.uid === uid &&
    (stat.mode & 0o7777n) === 0o600n &&
    stat.nlink === 1n &&
    matchesBytes()
  );
}

export function matchesStoreWrite(bytes: Buffer, writer: Buffer) {
  return bytes.length <= writer.length && bytes.equals(writer.subarray(0, bytes.length));
}

export const isRecordBasename = (name: string): boolean =>
  name.endsWith(".bin") && !/[/\\\0]/.test(name) && Buffer.from(name).toString() === name;

export function matchesRecordWrite(prefix: Buffer, size: bigint, keyId: string) {
  const start = Buffer.concat([RECORD_MAGIC, Buffer.from(keyId.replaceAll("-", ""), "hex")]);
  if (!matchesStoreWrite(prefix.subarray(0, start.length), start)) return false;
  if (prefix.length <= 33) return true;
  const sizeBytes = Buffer.alloc(8);
  prefix.copy(sizeBytes, 0, 33);
  const clearSize = sizeBytes.readBigUInt64BE();
  const total = clearSize + BigInt(RECORD_HEADER_BYTES + RECORD_TAG_BYTES);
  return total <= BigInt(Number.MAX_SAFE_INTEGER) && size <= total;
}

export function matchesKeyWrite(bytes: Buffer) {
  return (
    bytes.length <= KEY_FRAME_BYTES &&
    matchesStoreWrite(bytes.subarray(0, KEY_MAGIC.length), KEY_MAGIC) &&
    (bytes.length <= 11 || bytes[11]! >> 4 === 4) &&
    (bytes.length <= 13 || bytes[13]! >> 6 === 2)
  );
}

export function keyIdFromFrame(frame: Buffer) {
  if (frame.length !== KEY_FRAME_BYTES || !matchesKeyWrite(frame)) return undefined;
  return frame
    .subarray(5, 21)
    .toString("hex")
    .replace(/^(........)(....)(....)(....)(............)$/, "$1-$2-$3-$4-$5");
}

export function serializeStoreJournal(journal: object) {
  return Buffer.from(`${JSON.stringify(journal)}\n`);
}

export function matchesFirstPrepareWrite(
  bytes: Buffer,
  phase: "upgrade_prepare" | "downgrade_prepare",
  keyId: string | undefined,
) {
  const start = Buffer.from(`{"version":1,"phase":"${phase}","operationId":"`);
  if (!matchesStoreWrite(bytes.subarray(0, start.length), start)) return false;
  const sample = "00000000-0000-4000-8000-000000000000";
  const observed = bytes.subarray(start.length, start.length + sample.length).toString("latin1");
  for (const [index, character] of [...observed].entries()) {
    const expected = sample[index];
    if (expected === "-" || index === 14) {
      if (character !== expected) return false;
    } else if (!(index === 19 ? /^[89ab]$/ : /^[0-9a-f]$/).test(character)) {
      return false;
    }
  }
  const operationId = observed + sample.slice(observed.length);
  if (keyId === undefined) {
    return matchesStoreWrite(bytes, Buffer.from(`${start}${operationId}","keyId":"`));
  }
  const prepare = { version: 1, phase, operationId, keyId };
  if (matchesStoreWrite(bytes, serializeStoreJournal(prepare))) return true;
  const versionStart = Buffer.from(`${JSON.stringify(prepare).slice(0, -1)},"previousBuild":"`);
  if (!matchesStoreWrite(bytes.subarray(0, versionStart.length), versionStart)) return false;
  const tail = bytes.subarray(versionStart.length).toString("latin1");
  const quote = tail.indexOf('"');
  const version = quote === -1 ? tail : tail.slice(0, quote);
  return (
    ((quote === -1 && version === "") || /^[0-9][a-zA-Z0-9.+-]{0,127}$/.test(version)) &&
    (quote === -1 ||
      matchesStoreWrite(Buffer.from(tail.slice(quote), "latin1"), Buffer.from('"}\n')))
  );
}
