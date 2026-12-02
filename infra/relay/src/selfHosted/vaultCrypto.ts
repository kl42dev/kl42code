// @effect-diagnostics nodeBuiltinImport:off -- Canary AEAD is shared with the standalone Node escrow tool.
import * as NodeCrypto from "node:crypto";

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
