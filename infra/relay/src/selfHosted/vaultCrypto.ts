// @effect-diagnostics nodeBuiltinImport:off -- Canary AEAD is shared with the standalone Node escrow tool.
import * as NodeCrypto from "node:crypto";

import { parseUnambiguousJson } from "@t3tools/contracts/library";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface VaultCanary {
  readonly keyId: string;
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
}

const canaryBytes = 32;
const nonceBytes = 12;
const tagBytes = 16;

export function generateVaultKey(): NodeCrypto.KeyObject {
  const bytes = NodeCrypto.randomBytes(32);
  try {
    return NodeCrypto.createSecretKey(bytes);
  } finally {
    bytes.fill(0);
  }
}

function canaryAssociatedData(keyId: string) {
  return Buffer.from(JSON.stringify(["t3-vault-canary/v1", keyId]), "utf8");
}

export function sealVaultCanary(keyId: string, key: NodeCrypto.KeyObject): VaultCanary {
  const nonce = NodeCrypto.randomBytes(nonceBytes);
  const plaintext = NodeCrypto.randomBytes(canaryBytes);
  try {
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, nonce, {
      authTagLength: tagBytes,
    });
    cipher.setAAD(canaryAssociatedData(keyId));
    const ciphertext = Buffer.concat([
      cipher.update(plaintext),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return { keyId, nonce, ciphertext };
  } finally {
    plaintext.fill(0);
  }
}

export function authenticatesVaultCanary(canary: VaultCanary, key: NodeCrypto.KeyObject): boolean {
  if (
    canary.nonce.byteLength !== nonceBytes ||
    canary.ciphertext.byteLength !== canaryBytes + tagBytes
  ) {
    return false;
  }
  try {
    const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, canary.nonce, {
      authTagLength: tagBytes,
    });
    decipher.setAAD(canaryAssociatedData(canary.keyId));
    decipher.setAuthTag(canary.ciphertext.subarray(canaryBytes));
    const plaintext = decipher.update(canary.ciphertext.subarray(0, canaryBytes));
    try {
      const remaining = decipher.final();
      remaining.fill(0);
      return plaintext.length === canaryBytes && remaining.length === 0;
    } finally {
      plaintext.fill(0);
    }
  } catch {
    return false;
  }
}

const maximumMetadataBytes = 8192;
const maximumValueBytes = 131_072;
const maximumFields = 16;
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const fieldIdPattern = /^f_[1-9][0-9]{0,15}$/u;

function boundedText(minimum: number, maximum: number) {
  return Schema.String.check(
    Schema.makeFilter((value) => {
      if (/[\uD800-\uDFFF]/u.test(value)) return false;
      const length = Buffer.byteLength(value, "utf8");
      return length >= minimum && length <= maximum;
    }),
  );
}

const FieldId = Schema.String.check(
  Schema.makeFilter((id) => fieldIdPattern.test(id) && Number.isSafeInteger(Number(id.slice(2)))),
);
const ItemMetadata = Schema.Struct({
  title: boundedText(1, 128),
  tags: Schema.Array(boundedText(0, 32)).check(Schema.isMaxLength(16)),
  fields: Schema.Array(
    Schema.Struct({
      id: FieldId,
      label: boundedText(1, 64),
      type: Schema.Literals(["password", "token", "text"]),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(maximumFields)),
});
const ItemValues = Schema.Array(
  Schema.Struct({
    id: FieldId,
    value: boundedText(0, 4096),
  }),
).check(Schema.isMaxLength(maximumFields));

type ItemMetadata = typeof ItemMetadata.Type;
type ItemValues = typeof ItemValues.Type;
const decodeMetadata = Schema.decodeUnknownOption(ItemMetadata, { onExcessProperty: "error" });
const decodeValues = Schema.decodeUnknownOption(ItemValues, { onExcessProperty: "error" });

interface ItemCoordinates {
  readonly spaceId: string;
  readonly itemId: string;
  readonly version: number;
  readonly fieldCount: number;
  readonly kekId: string;
}

export interface VaultItemEnvelope extends ItemCoordinates {
  readonly dekNonce: Uint8Array;
  readonly wrappedDek: Uint8Array;
  readonly metaNonce: Uint8Array;
  readonly metaCiphertext: Uint8Array;
  readonly valueNonce: Uint8Array;
  readonly valueCiphertext: Uint8Array;
}

function validCoordinates(row: ItemCoordinates) {
  return (
    uuidPattern.test(row.spaceId) &&
    uuidPattern.test(row.itemId) &&
    uuidPattern.test(row.kekId) &&
    Number.isInteger(row.version) &&
    row.version >= 1 &&
    row.version <= 2_147_483_647 &&
    Number.isInteger(row.fieldCount) &&
    row.fieldCount >= 1 &&
    row.fieldCount <= maximumFields
  );
}

function wrapAssociatedData({ spaceId, itemId, version, kekId }: ItemCoordinates) {
  return Buffer.from(JSON.stringify(["t3-vault-dek/v1", spaceId, itemId, version, kekId]));
}

function payloadAssociatedData(
  { spaceId, itemId, version }: ItemCoordinates,
  kind: "meta" | "value",
) {
  return Buffer.from(JSON.stringify(["t3-vault/v1", spaceId, itemId, version, kind]));
}

function sealBytes(key: NodeCrypto.KeyObject, plaintext: Buffer, associatedData: Buffer) {
  const nonce = NodeCrypto.randomBytes(nonceBytes);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, nonce, { authTagLength: tagBytes });
  cipher.setAAD(associatedData);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return { nonce, ciphertext };
}

function openBytes(
  key: NodeCrypto.KeyObject,
  nonce: Uint8Array,
  sealed: Uint8Array,
  associatedData: Buffer,
) {
  try {
    const tagOffset = sealed.byteLength - tagBytes;
    const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, nonce, {
      authTagLength: tagBytes,
    });
    decipher.setAAD(associatedData);
    decipher.setAuthTag(sealed.subarray(tagOffset));
    const plaintext = decipher.update(sealed.subarray(0, tagOffset));
    try {
      decipher.final().fill(0);
      return plaintext;
    } catch (error) {
      plaintext.fill(0);
      throw error;
    }
  } catch {
    return undefined;
  }
}

function parsePayload(bytes: Buffer): unknown {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const json = parseUnambiguousJson(text);
    return json.ok ? json.value : undefined;
  } catch {
    return undefined;
  } finally {
    bytes.fill(0);
  }
}

function hasMatchingMetadata(metadata: ItemMetadata, fieldCount: number) {
  return (
    metadata.fields.length === fieldCount &&
    new Set(metadata.fields.map(({ id }) => id)).size === fieldCount
  );
}

function hasMatchingValues(metadata: ItemMetadata, values: ItemValues) {
  return (
    values.length === metadata.fields.length &&
    values.every(({ id }, index) => id === metadata.fields[index]?.id)
  );
}

export function sealVaultItem(
  coordinates: ItemCoordinates,
  kek: NodeCrypto.KeyObject,
  metadata: ItemMetadata,
  values: ItemValues,
) {
  if (!validCoordinates(coordinates)) return { ok: false, reason: "row_format" } as const;
  const checkedMetadata = decodeMetadata(metadata);
  if (
    Option.isNone(checkedMetadata) ||
    !hasMatchingMetadata(checkedMetadata.value, coordinates.fieldCount)
  ) {
    return { ok: false, reason: "metadata_format" } as const;
  }
  const checkedValues = decodeValues(values);
  if (
    Option.isNone(checkedValues) ||
    !hasMatchingValues(checkedMetadata.value, checkedValues.value)
  ) {
    return { ok: false, reason: "value_format" } as const;
  }

  const metaBytes = Buffer.from(JSON.stringify(checkedMetadata.value), "utf8");
  const valueBytes = Buffer.from(JSON.stringify(checkedValues.value), "utf8");
  const keyBytes = NodeCrypto.randomBytes(32);
  try {
    if (metaBytes.length > maximumMetadataBytes)
      return { ok: false, reason: "metadata_format" } as const;
    if (valueBytes.length > maximumValueBytes)
      return { ok: false, reason: "value_format" } as const;
    const dek = NodeCrypto.createSecretKey(keyBytes);
    const wrap = sealBytes(kek, keyBytes, wrapAssociatedData(coordinates));
    const meta = sealBytes(dek, metaBytes, payloadAssociatedData(coordinates, "meta"));
    const value = sealBytes(dek, valueBytes, payloadAssociatedData(coordinates, "value"));
    return {
      ok: true,
      envelope: {
        ...coordinates,
        dekNonce: wrap.nonce,
        wrappedDek: wrap.ciphertext,
        metaNonce: meta.nonce,
        metaCiphertext: meta.ciphertext,
        valueNonce: value.nonce,
        valueCiphertext: value.ciphertext,
      },
    } as const;
  } finally {
    metaBytes.fill(0);
    valueBytes.fill(0);
    keyBytes.fill(0);
  }
}

export function openVaultItem(
  row: VaultItemEnvelope,
  kek: NodeCrypto.KeyObject,
  mode: "metadata" | "full",
) {
  if (
    !validCoordinates(row) ||
    row.dekNonce.byteLength !== nonceBytes ||
    row.wrappedDek.byteLength !== 32 + tagBytes ||
    row.metaNonce.byteLength !== nonceBytes ||
    row.metaCiphertext.byteLength <= tagBytes ||
    row.metaCiphertext.byteLength > maximumMetadataBytes + tagBytes ||
    (mode === "full" &&
      (row.valueNonce.byteLength !== nonceBytes ||
        row.valueCiphertext.byteLength <= tagBytes ||
        row.valueCiphertext.byteLength > maximumValueBytes + tagBytes))
  ) {
    return { ok: false, reason: "row_format" } as const;
  }
  const unwrapped = openBytes(kek, row.dekNonce, row.wrappedDek, wrapAssociatedData(row));
  if (!unwrapped) return { ok: false, reason: "dek_authentication" } as const;
  const dek = NodeCrypto.createSecretKey(unwrapped);
  unwrapped.fill(0);
  const metaBytes = openBytes(
    dek,
    row.metaNonce,
    row.metaCiphertext,
    payloadAssociatedData(row, "meta"),
  );
  if (!metaBytes) return { ok: false, reason: "metadata_authentication" } as const;
  const metadata = decodeMetadata(parsePayload(metaBytes));
  if (Option.isNone(metadata) || !hasMatchingMetadata(metadata.value, row.fieldCount)) {
    return { ok: false, reason: "metadata_format" } as const;
  }
  if (mode === "metadata") return { ok: true, mode, metadata: metadata.value } as const;
  const valueBytes = openBytes(
    dek,
    row.valueNonce,
    row.valueCiphertext,
    payloadAssociatedData(row, "value"),
  );
  if (!valueBytes) return { ok: false, reason: "value_authentication" } as const;
  const values = decodeValues(parsePayload(valueBytes));
  if (Option.isNone(values) || !hasMatchingValues(metadata.value, values.value)) {
    return { ok: false, reason: "value_format" } as const;
  }
  return { ok: true, mode, metadata: metadata.value, values: values.value } as const;
}
