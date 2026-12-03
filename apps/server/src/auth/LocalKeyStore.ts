// @effect-diagnostics nodeBuiltinImport:off - The fixed host-key frame uses Node's operating system CSPRNG.
import * as NodeCrypto from "node:crypto";

import {
  type OpenSecretStoreHome,
  type SecretStoreFileIdentity,
  type StoreBoundary,
  type StoreFile,
  SecretStoreDiskError,
  sameIdentity,
} from "./secretStoreFiles.ts";
import type { HostRecordKey } from "./SecretStoreFormat.ts";
import type { ObservedEntry } from "./secretStoreRecovery.ts";

const DIRECTORY = "private-keys";
const KEY_NAME = "server-secret-store-key.v1";
const NEXT_NAME = ".server-secret-store-key.v1.next";
const MAGIC = Buffer.from("T3SK\x01");
const FRAME_SIZE = 53;

export interface LocalKey extends HostRecordKey, Disposable {
  readonly bytes: Buffer;
  readonly identity: SecretStoreFileIdentity;
  assertUnchanged(): void;
}

function readKey(file: StoreFile): LocalKey {
  const frame = file.readBounded(FRAME_SIZE);
  if (!isCompleteFrame(frame)) {
    frame.fill(0);
    throw new SecretStoreDiskError({ reason: "unsafe_image" });
  }
  const id = frame
    .subarray(5, 21)
    .toString("hex")
    .replace(/^(........)(....)(....)(....)(............)$/, "$1-$2-$3-$4-$5");
  return {
    id,
    bytes: frame.subarray(21),
    identity: file.identity,
    assertUnchanged: () => file.assertUnchanged(),
    [Symbol.dispose]: () => frame.fill(0),
  };
}

function isCompleteFrame(frame: Buffer) {
  return (
    frame.length === FRAME_SIZE &&
    frame.subarray(0, 5).equals(MAGIC) &&
    frame[11]! >> 4 === 4 &&
    frame[13]! >> 6 === 2
  );
}

export function observeLocalKey(
  home: OpenSecretStoreHome,
  expectedId?: string,
  expectedFile?: SecretStoreFileIdentity,
) {
  const scope = new DisposableStack();
  let key: LocalKey | undefined;
  let next: StoreFile | undefined;
  let entry: ObservedEntry = { kind: "absent" };
  let temp: "owned" | "foreign" | undefined;
  try {
    const directory = scope.use(home.base.directory(DIRECTORY));
    if (directory !== undefined) {
      const keyStat = directory.statAt(KEY_NAME);
      const nextStat = directory.statAt(NEXT_NAME);
      if (keyStat !== null) {
        directory.requireExactName(KEY_NAME);
        const file = scope.use(
          directory.file(KEY_NAME, keyStat, "private", nextStat === null ? 1 : 2),
        );
        key = scope.use(readKey(file));
        const matched =
          (expectedId === undefined || expectedId === key.id) &&
          (expectedFile === undefined || sameIdentity(expectedFile, file.identity));
        entry = { kind: "file", digest: "verified", identity: matched ? "verified" : "changed" };
      }
      if (nextStat !== null) {
        temp = "foreign";
        directory.requireExactName(NEXT_NAME);
        next = scope.use(directory.file(NEXT_NAME, nextStat, "private", key === undefined ? 1 : 2));
        const frame = next.readBounded(FRAME_SIZE);
        try {
          if (key === undefined) {
            const prefixSize = Math.min(frame.length, MAGIC.length);
            if (
              frame.subarray(0, prefixSize).equals(MAGIC.subarray(0, prefixSize)) &&
              (frame.length < FRAME_SIZE || isCompleteFrame(frame))
            )
              temp = "owned";
          } else if (
            next.stat.nlink === 2n &&
            sameIdentity(next.identity, key.identity) &&
            isCompleteFrame(frame)
          )
            temp = "owned";
        } finally {
          frame.fill(0);
        }
      }
    }
  } catch {
    if (temp === undefined) entry = { kind: "unreadable" };
  }
  const lifetime = scope.move();
  return { key, entry, temp, next, [Symbol.dispose]: () => lifetime.dispose() };
}

export function discardLocalKeyTemp(
  observed: ReturnType<typeof observeLocalKey>,
  fault: StoreBoundary,
) {
  const next = observed.next;
  if (observed.temp !== "owned" || next === undefined) {
    throw new SecretStoreDiskError({ reason: "unexpected_artifact" });
  }
  next.assertUnchanged();
  const { parent } = next;
  if (observed.key !== undefined) parent.sync("key-temp-observed", fault);
  fault("key-temp:before-unlink");
  parent.native.unlink(parent.fd, NEXT_NAME, "file");
  fault("key-temp:after-unlink");
  parent.sync("key-temp-parent", fault);
}

export function createLocalKey(home: OpenSecretStoreHome, fault: StoreBoundary): LocalKey {
  using before = observeLocalKey(home);
  if (before.entry.kind !== "absent" || before.temp !== undefined) {
    throw new SecretStoreDiskError({ reason: "already_exists" });
  }
  using parent = home.base.directory(DIRECTORY, "private", true)!;
  home.base.sync("key-directory-parent", fault);
  using next = parent.createFile(NEXT_NAME);
  const frame = Buffer.alloc(FRAME_SIZE);
  try {
    MAGIC.copy(frame);
    Buffer.from(NodeCrypto.randomUUID().replaceAll("-", ""), "hex").copy(frame, 5);
    NodeCrypto.randomFillSync(frame, 21);
    next.writeSmall(frame);
    next.sync("key-file", fault);
  } finally {
    frame.fill(0);
  }
  next.assertAttached();
  fault("key-publish:before-link");
  parent.native.link(parent.fd, NEXT_NAME, parent.fd, KEY_NAME);
  fault("key-publish:after-link");
  parent.sync("key-parent", fault);
  using linked = observeLocalKey(home);
  discardLocalKeyTemp(linked, fault);
  const scope = new DisposableStack();
  try {
    const directory = scope.use(home.base.directory(DIRECTORY)!);
    const published = directory.statAt(KEY_NAME);
    if (published === null) throw new SecretStoreDiskError({ reason: "identity_mismatch" });
    const key = scope.use(readKey(scope.use(directory.file(KEY_NAME, published))));
    if (!sameIdentity(next.identity, key.identity)) {
      throw new SecretStoreDiskError({ reason: "identity_mismatch" });
    }
    const lifetime = scope.move();
    return { ...key, [Symbol.dispose]: () => lifetime.dispose() };
  } finally {
    scope.dispose();
  }
}
