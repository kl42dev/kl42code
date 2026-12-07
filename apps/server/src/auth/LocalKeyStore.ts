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
import { hostKeyMeaning, type EntryFacts } from "./secretStoreEntries.ts";
import {
  KEY_FRAME_BYTES as FRAME_SIZE,
  KEY_MAGIC as MAGIC,
  KEY_DIRECTORY as DIRECTORY,
  KEY_NAME,
  KEY_TEMP_NAME as NEXT_NAME,
  keyIdFromFrame,
} from "./secretStoreTemp.ts";

export interface LocalKey extends HostRecordKey, Disposable {
  readonly bytes: Buffer;
  readonly identity: SecretStoreFileIdentity;
  readonly file: StoreFile;
  assertUnchanged(): void;
  syncForPrepare(fault: StoreBoundary): void;
}

function attachedKey(file: StoreFile, frame: Buffer, id: string): LocalKey {
  return {
    id,
    file,
    bytes: frame.subarray(21),
    identity: file.identity,
    assertUnchanged: () => file.assertUnchanged(),
    syncForPrepare(fault) {
      file.assertUnchanged();
      if (file.parent.statAt(NEXT_NAME) !== null)
        throw new SecretStoreDiskError({ reason: "unexpected_artifact" });
      file.sync("prepare-key", fault);
      file.parent.sync("prepare-key-parent", fault);
    },
    [Symbol.dispose]: () => frame.fill(0),
  };
}

function readKey(file: StoreFile): LocalKey {
  const frame = file.readBounded(FRAME_SIZE);
  const id = keyIdFromFrame(frame);
  if (id !== undefined) return attachedKey(file, frame, id);
  frame.fill(0);
  throw new SecretStoreDiskError({ reason: "unsafe_image" });
}

export function observeLocalKey(
  home: Pick<OpenSecretStoreHome, "base">,
  expectedId?: string,
  expectedFile?: SecretStoreFileIdentity,
) {
  using scope = new DisposableStack();
  const unavailable = { facts: { kind: "unreadable" } as const, bytes: null };
  const absent = { facts: { kind: "absent" } as const, bytes: null };
  let directory;
  let live: { facts: EntryFacts; bytes: Buffer | null; file?: StoreFile } = unavailable;
  let next: typeof live = absent;
  try {
    directory = scope.use(home.base.directory(DIRECTORY));
    if (directory === undefined) live = absent;
  } catch {
    // The key entry could not be observed within its private directory.
  }
  if (directory !== undefined) {
    const parent = directory;
    const observeFile = (name: string): typeof live => {
      try {
        const stat = parent.statAt(name);
        if (stat === null) return absent;
        parent.requireExactName(name);
        const file = scope.use(parent.file(name, stat, "private", 2));
        const bytes = file.readBounded(FRAME_SIZE);
        scope.defer(() => bytes.fill(0));
        return { facts: { kind: "file", exactName: true, stat: file.stat }, bytes, file };
      } catch {
        return unavailable;
      }
    };
    live = observeFile(KEY_NAME);
    next = observeFile(NEXT_NAME);
  }
  const meaning = hostKeyMeaning({
    live: live.facts,
    liveBytes: live.bytes,
    next: next.facts,
    nextBytes: next.bytes,
    uid: home.base.stat.uid,
    expectedId,
    expectedFile,
  });
  const key =
    meaning.id === undefined || live.file === undefined || live.bytes === null
      ? undefined
      : attachedKey(live.file, live.bytes, meaning.id);
  const lifetime = scope.move();
  return {
    key,
    directory,
    file: live.file,
    entry: meaning.entry,
    temp: meaning.temp,
    next: next.file,
    [Symbol.dispose]: () => lifetime.dispose(),
  };
}

export function discardLocalKeyTemp(
  observed: ReturnType<typeof observeLocalKey>,
  fault: StoreBoundary,
) {
  const next = observed.next;
  if (observed.temp !== "owned" || next === undefined) {
    throw new SecretStoreDiskError({ reason: "unexpected_artifact" });
  }
  const { parent } = next;
  if (observed.key !== undefined) parent.sync("key-temp-observed", fault);
  fault("key-temp:before-unlink");
  observed.key?.assertUnchanged();
  next.assertUnchanged();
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
    next.writeTemporaryBytes(frame, "key-file", fault);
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
