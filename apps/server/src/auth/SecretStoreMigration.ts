// @effect-diagnostics nodeBuiltinImport:off - Offline maintenance owns the durable protocol and directory descriptors.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodeUtil from "node:util";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import { resolveServiceDatabaseDirectories } from "../cloud/serviceUpdateFence.ts";
import { isSkillTreeNativeError } from "../skills/skillTreeNative.ts";
import { errnoCodeOf } from "./protectedDirectory.ts";
import * as SecretStoreAdmission from "./SecretStoreAdmission.ts";
import { acquireLayoutLock, reserveStoreWriter, SecretStoreLockError } from "./SecretStoreLock.ts";
import { withStoreWriter } from "./SecretStoreWriter.ts";
import {
  createLocalKey,
  discardLocalKeyTemp,
  observeLocalKey,
  type LocalKey,
} from "./LocalKeyStore.ts";
import {
  authenticateRecord,
  fingerprintClearRecord,
  manifestDigest,
  sealRecord,
} from "./SecretStoreFormat.ts";
import {
  openSecretStoreHome,
  openSecretStoreBase,
  sameIdentity,
  type OpenSecretStoreHome,
  type StoreBoundary as DiskBoundary,
  type StoreDirectory,
  type StoreFile,
} from "./secretStoreFiles.ts";
import { classifySecretStoreLayout, probeUntouchedSecretStore } from "./secretStoreLayout.ts";
import {
  decodeSecretStoreJournal,
  LEGACY_SECRETS_DIRNAME,
  MAX_LAYOUT_MARKER_BYTES,
  recoveryPhase,
  SECRET_STORE_LAYOUT_FILENAME,
  SECRET_STORE_LAYOUT_NEXT_FILENAME,
  SECRET_STORE_PLAN_TRANSITION_DIR,
  V2_SECRETS_DIRNAME,
  type CommitSecretStoreJournal,
  type PrepareSecretStoreJournal,
  type SecretStoreJournal,
} from "./secretStoreJournal.ts";
import { probeAtomicExchange, qualifyConversionVolume } from "./secretStoreConversionStorage.ts";
import { localKeyRefusal } from "./secretStoreRecovery.ts";
import { sweepSealedRecordTemps } from "./secretStoreRecords.ts";
import {
  EMPTY_RETIREMENT,
  FENCE_STAGE,
  formCleanup,
  formCommit,
  operationIdOf,
  V1_NEXT,
  V1_PREVIOUS,
  V2_NEXT,
  V2_PREVIOUS,
} from "./secretStoreEntries.ts";
import {
  diskReason,
  FENCE_BYTES,
  formRetirement,
  observe,
  readJournal,
  recordFile,
  retirementDigests,
  sameTimes,
  scanRecords,
  observeSecretStoreStatus,
  openObservedHome,
  conversionOnlyReason,
  homeFailureReason,
  SecretStoreTransitionError,
  type MigrationPaths,
  type MigrationReason,
  type Observed,
  type RecordProof,
} from "./secretStoreObserver.ts";

export { diskReason, SecretStoreTransitionError };

function tryStatusRecordLease(stateDir: string, lifetime: DisposableStack) {
  try {
    using scope = new DisposableStack();
    const layout = acquireLayoutLock(stateDir, { mode: "shared", busyTimeoutMs: 0 });
    scope.defer(layout.release);
    const reservation = reserveStoreWriter(stateDir, () => Semaphore.makeUnsafe(1), false);
    scope.defer(reservation.release);
    if (!Effect.runSync(reservation.coordination.takeIfAvailable(1))) return undefined;
    scope.defer(() => Effect.runSync(reservation.coordination.release(1)));
    const writer = reservation.acquire();
    scope.defer(writer.release);
    lifetime.use(scope.move());
    return writer;
  } catch (cause) {
    if (!(cause instanceof SecretStoreLockError)) throw cause;
    if (cause.reason !== "lock_missing") return undefined;
  }
  // An offline store may predate its first writer lock. Status must not create one.
  try {
    const layout = acquireLayoutLock(stateDir, { mode: "exclusive", busyTimeoutMs: 0 });
    lifetime.defer(layout.release);
    return layout;
  } catch (cause) {
    if (!(cause instanceof SecretStoreLockError)) throw cause;
    return undefined;
  }
}

export async function statusSecretStore(paths: MigrationPaths) {
  const quick = probeUntouchedSecretStore(paths.stateDir, paths.baseDir);
  if (quick === "restore_journal") {
    return {
      phase: "unavailable",
      action: { refuse: "restore_journal" },
      upgradeRefusal: undefined,
    } as const;
  }
  if (quick !== "legacy" && quick !== "absent") {
    using scope = new DisposableStack();
    const lease = tryStatusRecordLease(paths.stateDir, scope);
    return await observeSecretStoreStatus(paths, lease);
  }
  try {
    using home = openSecretStoreBase(
      paths.baseDir,
      paths.stateDir,
      paths.platform,
      paths.architecture,
      paths.signal,
    );
    using key = home === undefined ? undefined : observeLocalKey(home);
    return {
      phase: quick,
      action: "legacy" as const,
      keyId: quick === "legacy" ? key?.key?.id : undefined,
      upgradeRefusal: localKeyRefusal(key?.entry, false),
    };
  } catch (cause) {
    return { phase: quick, action: "legacy" as const, upgradeRefusal: diskReason(cause) };
  }
}
import { serializeStoreJournal } from "./secretStoreTemp.ts";

function withHome(paths: MigrationPaths) {
  try {
    return openSecretStoreHome(
      paths.baseDir,
      paths.stateDir,
      paths.platform,
      paths.architecture,
      false,
      paths.signal,
    );
  } catch (cause) {
    throw new SecretStoreTransitionError(homeFailureReason(cause));
  }
}

type Slot = readonly [
  parent: StoreDirectory,
  name: string,
  entry?: Entry | undefined,
  bytes?: Buffer | undefined,
];
type StoreBoundary = DiskBoundary & {
  inspect?: (scope: DisposableStack) => Promise<Observed>;
  settlePrepare?: (first: Observed) => Promise<boolean>;
  verifyAbort?: () => Promise<void>;
  key?: LocalKey | undefined;
  control?: ReturnType<typeof markerProof>;
  state?: StoreDirectory;
  stage?: string;
  cut?: boolean;
};

const markerProof = (file?: StoreFile) =>
  file && { identity: file.identity, bytes: file.readBounded(MAX_LAYOUT_MARKER_BYTES) };
const sameEntry = (a?: Pick<Entry, "identity">, b?: Pick<Entry, "identity">) =>
  a && b ? sameIdentity(a.identity, b.identity) : a === b;

export function readMoveResult(left: Slot, right: Slot, mount: string, exchange = false) {
  using scope = new DisposableStack();
  const open = ([parent, name]: Slot) => {
    checkOperand(parent, mount, parent, false);
    const stat = parent.statAt(name);
    if (!stat) return undefined;
    const entry = scope.use(
      stat.kind === "directory"
        ? parent.directory(name, "trusted")
        : parent.file(name, stat, "trusted"),
    );
    if (!entry) throw new SecretStoreTransitionError("identity_mismatch");
    checkOperand(parent, mount, entry, false);
    return entry;
  };
  const matches = (entry: Entry | undefined, expected: Slot) =>
    sameEntry(entry, expected[2]) &&
    (!expected[3] ||
      (entry &&
        "readBounded" in entry &&
        entry.readBounded(MAX_LAYOUT_MARKER_BYTES).equals(expected[3])));
  const a = open(left),
    b = open(right);
  if (!left[2] || sameEntry(left[2], right[2])) return "indeterminate";
  if (matches(a, left) && matches(b, right)) return "before";
  if (matches(b, left) && (exchange ? matches(a, right) : !a))
    return exchange ? "swapped" : "moved";
  return "indeterminate";
}

function maintenanceFailure(
  cause: unknown,
  stage: string,
  outcome: SecretStoreTransitionError["outcome"],
  exchange = false,
) {
  const operation = isSkillTreeNativeError(cause)
    ? cause.call
    : cause instanceof Error && "syscall" in cause
      ? cause.syscall
      : undefined;
  const call =
    typeof operation === "string" &&
    /^(?:renameat(?:2|x_np)?|unlinkat|mkdirat|openat|linkat|f?chmod|f?sync|fcntl|faccessat|ioctl|flistxattr|fgetattrlist|futimens|fstatfs(?:\$INODE64)?|write|read|statx|flags-or-acl|acl|inode-flags|project|creation-mode)$/.test(
      operation,
    )
      ? operation
      : undefined;
  const errno = errnoCodeOf(cause);
  const code = errno && Object.hasOwn(NodeOS.constants.errno, errno) ? errno : undefined;
  return new SecretStoreTransitionError(
    exchange && outcome === "before" && call === "renameat2" && code === "EINVAL"
      ? "unsupported_filesystem"
      : diskReason(cause),
    [stage, call, code].filter(Boolean).join(" "),
    outcome,
  );
}

export function publishRestoredV2LayoutMarker(state: StoreDirectory, keyId: string) {
  const name = SECRET_STORE_LAYOUT_FILENAME;
  const temp = SECRET_STORE_LAYOUT_NEXT_FILENAME;
  const bytes = serializeStoreJournal({ version: 1, phase: "v2", keyId });
  if (decodeSecretStoreJournal(bytes) === null)
    throw new SecretStoreTransitionError("invalid_journal");
  using scope = new DisposableStack();
  const prior = readJournal(state, name, scope);
  if (prior && !prior.bytes.equals(bytes))
    throw new SecretStoreTransitionError("identity_mismatch");
  if (state.statAt(temp)) {
    state.requireExactName(temp);
    state.native.unlink(state.fd, temp, "file");
  }
  const fault: StoreBoundary = () => {};
  if (!prior) {
    using next = state.createFile(temp);
    next.writeSmall(bytes);
    next.sync("restore-layout-next", fault);
    next.assertAttached();
    state.native.rename(state.fd, temp, state.fd, name, "exclusive");
  }
  state.sync("restore-layout", fault);
}

type SurvivorCheck = (name?: string) => Promise<void>;

async function publishJournal(
  state: StoreDirectory,
  prior: StoreFile | undefined,
  journal: SecretStoreJournal,
  fault: StoreBoundary,
  boundary: string = recoveryPhase(journal),
  verify?: SurvivorCheck,
) {
  const bytes = serializeStoreJournal(journal);
  if (decodeSecretStoreJournal(bytes) === null || bytes.length > MAX_LAYOUT_MARKER_BYTES) {
    throw new SecretStoreTransitionError("invalid_journal");
  }
  if (!NodeUtil.isDeepStrictEqual(markerProof(prior), fault.control))
    throw new SecretStoreTransitionError("identity_mismatch", boundary, "indeterminate");
  using next = state.createFile(SECRET_STORE_LAYOUT_NEXT_FILENAME);
  next.writeTemporaryBytes(bytes, `${boundary}-marker`, fault);
  next.sync(`${boundary}-marker`, fault);
  fault(`${boundary}:before-rename`);
  try {
    if (verify) await verify();
    if (fault.verifyAbort) await fault.verifyAbort();
  } catch (reason) {
    if (fault.cut || state.signal?.aborted) throw reason;
    const failedAt = fault.stage ?? boundary;
    try {
      next.assertAttached();
      state.native.unlink(state.fd, next.name, "file");
      state.sync("marker-temp-parent", fault);
    } catch {} // Preserve the verification reason if cleanup also fails.
    fault.stage = failedAt;
    throw reason;
  }
  using scope = new DisposableStack();
  const staged = readJournal(state, next.name, scope);
  if (!staged || !sameEntry(next, staged.file) || !bytes.equals(staged.bytes))
    throw new SecretStoreTransitionError("identity_mismatch", boundary, "indeterminate");
  await relocate(
    staged.file,
    state,
    next.name,
    state,
    SECRET_STORE_LAYOUT_FILENAME,
    boundary,
    fault,
    { bytes, prior },
  );
  fault.control = { identity: next.identity, bytes };
}

async function relocate(
  entry: StoreDirectory | StoreFile,
  from: StoreDirectory,
  source: string,
  to: StoreDirectory,
  target: string,
  boundary: string,
  fault: StoreBoundary,
  change?: { bytes: Buffer; prior: StoreFile | undefined } | { peer: Entry; marker: StoreFile },
) {
  const swap = change && "peer" in change ? change : undefined;
  const journal = change && "bytes" in change ? change : undefined;
  if (!journal) fault(`${boundary}:before-rename`);
  const mount = from.native.storeMount(from.fd).id;
  const prior = swap?.peer ?? journal?.prior;
  const fenceBytes = (operand: Entry) => ("readBounded" in operand ? FENCE_BYTES : undefined);
  const left: Slot = [from, source, entry, swap ? fenceBytes(entry) : journal?.bytes];
  const right: Slot = [
    to,
    target,
    prior,
    swap ? fenceBytes(swap.peer) : journal && fault.control?.bytes,
  ];
  const read = () =>
    swap && !NodeUtil.isDeepStrictEqual(fault.control, markerProof(swap.marker))
      ? "indeterminate"
      : readMoveResult(left, right, mount, !!swap);
  try {
    if (read() !== "before") throw new SecretStoreTransitionError("identity_mismatch");
    for (const operand of [entry, to, prior]) if (operand) checkOperand(from, mount, operand);
    const mode = swap ? "exchange" : prior ? "plain" : "exclusive";
    from.native.rename(from.fd, source, to.fd, target, mode);
    fault(`${boundary}:after-rename`);
    to.sync(journal ? `${boundary}-marker-parent` : `${boundary}-destination`, fault);
    if (from !== to) from.sync(`${boundary}-source`, fault);
    if (read() !== (swap ? "swapped" : "moved"))
      throw new SecretStoreTransitionError("identity_mismatch");
  } catch (cause) {
    if (fault.cut || from.signal?.aborted) throw cause;
    let outcome: ReturnType<typeof readMoveResult> = "indeterminate";
    try {
      using scope = new DisposableStack();
      const fresh = await fault.inspect!(scope);
      if (
        [from, to].every((dir) => sameEntry(dir, fault.state) || sameEntry(dir, fresh.operation)) &&
        (journal || NodeUtil.isDeepStrictEqual(fault.control, markerProof(fresh.marker)))
      ) {
        outcome = read();
        if (journal && outcome === "moved")
          fault.control = { identity: entry.identity, bytes: journal.bytes };
      }
    } catch {} // An unreadable attachment cannot prove either outcome.
    throw maintenanceFailure(cause, fault.stage ?? boundary, outcome, !!swap);
  }
}

async function unlink(
  file: StoreFile,
  boundary: string,
  fault: StoreBoundary,
  verify?: SurvivorCheck,
) {
  fault(`${boundary}:before-unlink`);
  if (verify) await verify(file.name);
  if (fault.verifyAbort) await fault.verifyAbort();
  file.assertUnchanged();
  file.parent.native.unlink(file.parent.fd, file.name, "file");
  fault(`${boundary}:after-unlink`);
  file.parent.sync(`${boundary}-parent`, fault);
}

async function removeEmpty(
  directory: StoreDirectory,
  name: string,
  parent: StoreDirectory,
  boundary: string,
  fault: StoreBoundary,
) {
  fault(`${boundary}:before-rmdir`);
  if (fault.verifyAbort) await fault.verifyAbort();
  directory.assertAttached();
  parent.native.unlink(parent.fd, name, "directory");
  fault(`${boundary}:after-rmdir`);
  parent.sync(boundary, fault);
}

async function retireDirectory(
  state: StoreDirectory,
  directory: StoreDirectory,
  name: string,
  operation: StoreDirectory,
  journal: PrepareSecretStoreJournal | Extract<SecretStoreJournal, { cleanupOperationId: string }>,
  fault: StoreBoundary,
  verify: SurvivorCheck,
  sealedKey?: LocalKey,
) {
  const preparing = !("cleanupOperationId" in journal);
  const records = preparing
    ? await scanDurableRecords(directory, undefined, (file) =>
        file.sync("abort-candidate-record", fault),
      )
    : await scanRecords(directory);
  if (preparing) directory.sync("abort-candidate-directory", fault);
  const digests = retirementDigests(records);
  if ("cleanupOperationId" in journal && journal.retirement === undefined) {
    const committed = sealedKey === undefined ? records : await scanRecords(directory, sealedKey);
    if (
      manifestDigest(committed) !== journal.cleanupManifestDigest ||
      committed.length !== records.length ||
      committed.some(
        (record, index) =>
          !sameIdentity(record.identity, records[index]!.identity) ||
          record.changed !== records[index]!.changed,
      )
    )
      throw new SecretStoreTransitionError("manifest_mismatch");
  }
  const retirement = journal.retirement;
  if (
    retirement !== undefined &&
    (!sameIdentity(directory.identity, retirement.directory) ||
      (digests[0] !== retirement.digest && digests[0] !== retirement.nextDigest))
  )
    throw new SecretStoreTransitionError("manifest_mismatch");

  let expected = journal;
  let index = 0;
  for (const record of records) {
    using markerScope = new DisposableStack();
    const marker = readJournal(state, SECRET_STORE_LAYOUT_FILENAME, markerScope);
    if (JSON.stringify(marker?.journal) !== JSON.stringify(expected)) {
      throw new SecretStoreTransitionError("identity_mismatch");
    }
    const proof = formRetirement(directory, digests, index);
    const next = { ...journal, retirement: proof };
    await publishJournal(state, marker!.file, next, fault, "retirement", verify);
    expected = next;
    using file = recordFile(directory, record.basename, false);
    const current = await fingerprintClearRecord(record.basename, file.source());
    if (
      !sameIdentity(file.identity, record.identity) ||
      file.stat.ctimeNs !== record.changed ||
      current.clearSize !== record.clearSize ||
      current.clearDigest !== record.clearDigest
    ) {
      throw new SecretStoreTransitionError("identity_mismatch");
    }
    await unlink(file, "retirement-record", fault, verify);
    index += 1;
  }
  if (records.length === 0 && retirement === undefined) {
    using markerScope = new DisposableStack();
    const marker = readJournal(state, SECRET_STORE_LAYOUT_FILENAME, markerScope);
    if (JSON.stringify(marker?.journal) !== JSON.stringify(expected)) {
      throw new SecretStoreTransitionError("identity_mismatch");
    }
    await publishJournal(
      state,
      marker!.file,
      {
        ...journal,
        retirement: { directory: directory.identity, digest: EMPTY_RETIREMENT },
      },
      fault,
      "retirement",
      verify,
    );
  }
  directory.sync("retirement-directory", fault);
  return removeEmpty(directory, name, operation, "retirement-park", fault);
}

type Transition = "upgrade" | "downgrade";

type Entry = StoreDirectory | StoreFile;
type StorageProof = { mount: string; endpoints: ReadonlyArray<Entry["identity"] | undefined> };

function checkOperand(parent: StoreDirectory, mount: string, entry: Entry, rights = true) {
  const { native } = parent;
  if ("parent" in entry) entry.assertUnchanged();
  else entry.assertAttached();
  for (;;) {
    if (rights) native.checkStoreOperand(entry.fd, entry.stat.isDirectory());
    const slot = "location" in entry ? entry.location : entry;
    if ("parent" in slot) slot.parent.requireExactName(slot.name);
    const fresh = !("parent" in slot)
      ? native.openRoot(slot.absolutePath)
      : entry.stat.isDirectory()
        ? native.openDirectory(slot.parent.fd, slot.name)
        : native.openFile(slot.parent.fd, slot.name);
    try {
      if (native.storeMount(fresh).id !== mount || native.storeMount(entry.fd).id !== mount)
        throw new SecretStoreTransitionError("unsupported_filesystem");
      const stat = native.stat(fresh);
      if (stat.dev !== entry.stat.dev || stat.ino !== entry.stat.ino)
        throw new SecretStoreTransitionError("identity_mismatch");
    } finally {
      native.close(fresh);
    }
    if (!("parent" in slot)) return;
    entry = slot.parent;
  }
}

export function checkCoordinationBirth(stateDir: string) {
  const { directories } = resolveServiceDatabaseDirectories(stateDir);
  if (directories.length > 1) throw new SecretStoreTransitionError("unsafe_home");
}

export function holdConversionStorage(
  paths: MigrationPaths,
  direction: Transition,
  prior?: StorageProof,
) {
  if (probeUntouchedSecretStore(paths.stateDir, paths.baseDir) === "restore_journal")
    throw new SecretStoreTransitionError("restore_journal");
  using scope = new DisposableStack();
  const home = scope.use(openObservedHome(paths));
  if (!home) throw new SecretStoreTransitionError("unsafe_home");
  const { base, state } = home;
  const { native, fd } = base;
  const mount = qualifyConversionVolume(native, fd, paths.baseDir);
  const { action, legacy, sealed, fence, marker, next, key } = observe(home, scope, "layout");
  if (typeof action !== "string") throw new SecretStoreTransitionError(action.refuse);
  if (action !== "legacy" && action !== "v2")
    throw new SecretStoreTransitionError("layout_recovery");
  const refusal = localKeyRefusal(key?.entry, action === "v2");
  if (refusal) throw new SecretStoreTransitionError(refusal);
  if (direction === "upgrade" && action === "legacy" && !legacy)
    throw new SecretStoreTransitionError("legacy_store_uninitialized");
  if (!state) throw new SecretStoreTransitionError("already_legacy");
  const entries = [base, state, legacy, sealed, fence, marker, next];
  entries.push(key?.directory, key?.file, key?.next);
  const proof = { mount, endpoints: entries.map((entry) => entry?.identity) };
  if (prior && !NodeUtil.isDeepStrictEqual(proof, prior))
    throw new SecretStoreTransitionError("identity_mismatch");
  const qualify = (entry: Entry) => checkOperand(base, mount, entry);
  for (const entry of entries) if (entry) qualify(entry);
  native.checkStoreBirth(state.fd, true);
  native.checkStoreBirth(key?.directory?.fd ?? fd, !key?.directory);
  const lifetime = scope.move();
  return { proof, home: { ...home, state }, qualify, [Symbol.dispose]: () => lifetime.dispose() };
}

function holdProbedStorage(input: TransitionInput) {
  if (input.command !== "upgrade" && input.command !== "downgrade") return undefined;
  if (input.lease.mode !== "exclusive") throw new SecretStoreTransitionError("layout_recovery");
  input.lease.assertHeld(input.stateDir);
  const storage = holdConversionStorage(input, input.command, input.storage);
  try {
    storage.home.state.assertAttached();
    probeAtomicExchange(storage.home.state.fd, storage.home.state.native);
    return storage;
  } catch (cause) {
    storage[Symbol.dispose]();
    throw cause;
  }
}

async function scanDurableRecords(
  directory: StoreDirectory,
  key: LocalKey | undefined,
  sync: (file: StoreFile) => void,
) {
  const records = [];
  for (const name of directory.names().toSorted()) {
    // Pin the inode across the observer's fingerprint and the durability barrier.
    using file = recordFile(directory, name, key !== undefined);
    const [record] = await scanRecords(directory, key, [name]);
    if (!record || !sameIdentity(record.identity, file.identity))
      throw new SecretStoreTransitionError("identity_mismatch");
    sync(file);
    file.assertUnchanged();
    records.push(record);
  }
  directory.assertAttached();
  return records;
}

function survivorCheck(
  directory: StoreDirectory,
  key: LocalKey | undefined,
  records: readonly RecordProof[],
): SurvivorCheck {
  const digest = retirementDigests(records)[0];
  const members = new Map(
    records.map((record) => [record.basename, retirementDigests([record])[0]]),
  );
  return async (name) => {
    const current = await scanRecords(directory, key, name === undefined ? undefined : [name]);
    if (retirementDigests(current)[0] !== (name === undefined ? digest : members.get(name)))
      throw new SecretStoreTransitionError("manifest_mismatch");
    key?.assertUnchanged();
  };
}

async function beginTransition(
  { home, qualify, proof }: ReturnType<typeof holdConversionStorage>,
  observed: Observed,
  direction: Transition,
  previousBuild: string | undefined,
  fault: StoreBoundary,
) {
  const { state } = home;
  using scope = new DisposableStack();
  const upgrading = direction === "upgrade";
  if (upgrading) {
    const reason = localKeyRefusal(observed.key?.entry, false);
    if (reason !== undefined) throw new SecretStoreTransitionError(reason);
  }
  const source = upgrading ? observed.legacy : observed.sealed;
  if (!source) throw new SecretStoreTransitionError("legacy_store_uninitialized");
  const key = observed.key?.key ?? scope.use(createLocalKey(home, fault));
  fault.key = key;
  key.syncForPrepare(fault);
  home.base.sync("prepare-key-directory", fault);
  const sourceRecords = await scanDurableRecords(source, upgrading ? undefined : key, (file) =>
    file.sync("prepare-original-record", fault),
  );
  source.sync(`${direction}-original`, fault);
  state.sync(`${direction}-original-parent`, fault);
  const operationId = NodeCrypto.randomUUID();
  const prepare: PrepareSecretStoreJournal = {
    version: 1,
    phase: upgrading ? "upgrade_prepare" : "downgrade_prepare",
    operationId,
    keyId: key.id,
    ...(previousBuild === undefined ? {} : { previousBuild }),
  };
  fault.settlePrepare = async (first) => {
    const owned = (fresh: Observed) =>
      fresh.phase === prepare.phase &&
      operationIdOf(fresh.journal) === operationId &&
      (fresh.action === "discard-marker-temp" || fresh.action === `abort-${direction}`);
    if (!owned(first)) return false;
    const stable = upgrading ? "legacy" : "v2";
    const verify = async (fresh: Observed, settled = false) => {
      if (!owned(fresh) && !(settled && fresh.phase === stable && fresh.action === stable))
        throw new SecretStoreTransitionError("identity_mismatch");
      const current = upgrading ? fresh.legacy : fresh.sealed;
      if (!current || !sameEntry(current, source) || !sameEntry(observed.fence, fresh.fence))
        throw new SecretStoreTransitionError("identity_mismatch");
      const attached = (entry: Entry) => checkOperand(home.base, proof.mount, entry, false);
      const records = await scanRecords(
        current,
        upgrading ? undefined : fresh.key?.key,
        undefined,
        attached,
      );
      if (!NodeUtil.isDeepStrictEqual(records, sourceRecords))
        throw new SecretStoreTransitionError("manifest_mismatch");
      for (const entry of [current, fresh.fence, fresh.key?.file]) if (entry) attached(entry);
      if (!NodeUtil.isDeepStrictEqual(fault.control, markerProof(fresh.marker)))
        throw new SecretStoreTransitionError("identity_mismatch");
    };
    fault.verifyAbort = async () => {
      using check = new DisposableStack();
      await verify(await fault.inspect!(check));
    };
    let acted = false;
    for (;;) {
      using row = new DisposableStack();
      const fresh = acted ? await fault.inspect!(row) : first;
      await verify(fresh, acted);
      if (fresh.action === stable) return true;
      await execute(home, fresh, fault);
      acted = true;
    }
  };
  await publishJournal(state, observed.marker, prepare, fault);

  const root = scope.use(state.directory(SECRET_STORE_PLAN_TRANSITION_DIR, "private", true))!;
  state.sync("transition-root-parent", fault);
  const operation = scope.use(root.directory(operationId, "private", true))!;
  root.sync("operation-directory", fault);
  const noteOperation = { ...prepare, operationDir: operation.identity };
  const prepared = () => readJournal(state, SECRET_STORE_LAYOUT_FILENAME, scope)!.file;
  await publishJournal(state, prepared(), noteOperation, fault, "prepare-operation");
  const candidate = scope.use(operation.directory(upgrading ? V2_NEXT : V1_NEXT, "private", true))!;
  operation.sync("candidate-parent", fault);
  await publishJournal(
    state,
    prepared(),
    { ...noteOperation, candidateDir: candidate.identity },
    fault,
    "prepare-candidate",
  );

  for (const record of sourceRecords) {
    using prior = recordFile(source, record.basename, !upgrading);
    using output = candidate.createFile(record.basename);
    if (!sameIdentity(prior.identity, record.identity) || prior.stat.ctimeNs !== record.changed) {
      throw new SecretStoreTransitionError("identity_mismatch");
    }
    const write = (chunk: Buffer) => output.write(chunk);
    const copied = upgrading
      ? await sealRecord(key, record.basename, prior.source(), write)
      : await authenticateRecord(key, record.basename, prior.source(), write);
    if (copied.clearDigest !== record.clearDigest)
      throw new SecretStoreTransitionError("manifest_mismatch");
    prior.assertUnchanged();
    output.parent.native.setModifiedTime(output.fd, record.modified);
    output.sync(`${direction}-stage-record`, fault);
  }
  candidate.sync(`${direction}-stage-directory`, fault);
  operation.sync(`${direction}-stage-parent`, fault);
  using written = upgrading ? operation.createFile(FENCE_STAGE) : undefined;
  if (written) {
    written.writeTemporaryBytes(FENCE_BYTES, "upgrade-fence", fault);
    written.sync("upgrade-fence", fault);
    operation.sync("upgrade-fence-parent", fault);
  }
  const manifest = manifestDigest(sourceRecords);
  const commit = formCommit(
    noteOperation,
    source.identity,
    candidate.identity,
    operation.identity,
    key.identity,
    manifest,
    observed.fence?.identity,
  );
  await publishJournal(state, prepared(), commit, fault, commit.phase, async () => {
    const verified = await scanRecords(candidate, upgrading ? key : undefined);
    const original = await scanRecords(source, upgrading ? undefined : key, undefined, qualify);
    if (
      manifest !== manifestDigest(verified) ||
      !sameTimes(sourceRecords, verified) ||
      !NodeUtil.isDeepStrictEqual(sourceRecords, original)
    )
      throw new SecretStoreTransitionError("manifest_mismatch");
    using staged = written
      ? operation.file(FENCE_STAGE, operation.native.stat(written.fd))
      : undefined;
    const fence = staged ?? observed.fence!;
    if (!fence.readBounded(FENCE_BYTES.length).equals(FENCE_BYTES))
      throw new SecretStoreTransitionError("identity_mismatch");
    for (const entry of [source, candidate, key.file, fence]) qualify(entry);
  });
}

async function finishOperation(state: StoreDirectory, observed: Observed, fault: StoreBoundary) {
  if (observed.operation !== undefined) {
    await removeEmpty(
      observed.operation,
      operationIdOf(observed.journal)!,
      observed.root!,
      "operation-retired",
      fault,
    );
  }
  if (observed.root !== undefined) {
    await removeEmpty(
      observed.root,
      SECRET_STORE_PLAN_TRANSITION_DIR,
      state,
      "transition-retired",
      fault,
    );
  }
}

async function execute(home: OpenSecretStoreHome, observed: Observed, fault: StoreBoundary) {
  const { action, journal, operation, marker } = observed;
  const { state } = home;
  if (typeof action !== "string") throw new SecretStoreTransitionError(action.refuse);
  if (action === "discard-key-temp") return discardLocalKeyTemp(observed.key!, fault);
  if (action === "discard-marker-temp") {
    marker?.assertUnchanged();
    return unlink(observed.next!, "marker-temp", fault);
  }
  const key = observed.key?.key;
  key?.assertUnchanged();
  // Sync the observed namespace before advancing a rename that may have survived without its syncs.
  for (const directory of [
    observed.legacy,
    observed.sealed,
    observed.v1Next,
    observed.v2Next,
    observed.v1Previous,
    observed.v2Previous,
    observed.clearStage,
    operation,
    observed.root,
    state,
  ]) {
    directory?.sync("observed-directory", fault);
  }
  for (const file of [observed.fence, observed.fenceStage, marker]) {
    file?.sync("observed-file", fault);
  }
  switch (action) {
    case "abort-upgrade":
    case "abort-downgrade": {
      const upgrade = action === "abort-upgrade";
      const survivor = upgrade ? observed.legacy! : observed.sealed!;
      const verified = await scanDurableRecords(survivor, upgrade ? undefined : key, (file) =>
        file.sync("retirement-survivor", fault),
      );
      survivor.sync("abort-survivor-directory", fault);
      key?.assertUnchanged();
      if (upgrade && observed.fenceStage)
        return unlink(observed.fenceStage, "prepare-fence", fault);
      const directory = upgrade ? observed.v2Next : observed.v1Next;
      if (directory !== undefined) {
        const prepare = journal as PrepareSecretStoreJournal;
        if (prepare.candidateDir === undefined) {
          if (directory.names().length !== 0) throw new SecretStoreTransitionError("proof_missing");
          await publishJournal(
            state,
            marker,
            { ...prepare, candidateDir: directory.identity },
            fault,
            "prepare-candidate",
          );
          return;
        }
        await retireDirectory(
          state,
          directory,
          upgrade ? V2_NEXT : V1_NEXT,
          operation!,
          journal as PrepareSecretStoreJournal,
          fault,
          survivorCheck(survivor, upgrade ? undefined : key, verified),
        );
        return;
      }
      await finishOperation(state, observed, fault);
      await publishJournal(
        state,
        marker,
        upgrade ? { version: 1, phase: "legacy" } : { version: 1, phase: "v2", keyId: key!.id },
        fault,
      );
      return;
    }
    case "publish-v2":
      return relocate(
        observed.v2Next!,
        operation!,
        V2_NEXT,
        state,
        V2_SECRETS_DIRNAME,
        action,
        fault,
      );
    case "exchange-upgrade":
    case "exchange-downgrade": {
      const up = action === "exchange-upgrade";
      return relocate(
        up ? observed.fenceStage! : observed.clearStage!,
        operation!,
        FENCE_STAGE,
        state,
        LEGACY_SECRETS_DIRNAME,
        action,
        fault,
        { peer: up ? observed.legacy! : observed.fence!, marker: marker! },
      );
    }
    case "park-source":
      return relocate(
        observed.clearStage!,
        operation!,
        FENCE_STAGE,
        operation!,
        V1_PREVIOUS,
        action,
        fault,
      );
    case "commit-v2":
    case "commit-legacy": {
      const commit = journal as CommitSecretStoreJournal;
      const isV2 = action === "commit-v2";
      await publishJournal(
        state,
        marker,
        formCleanup(commit, isV2, (isV2 ? observed.fence : observed.fenceStage)!.identity),
        fault,
      );
      return;
    }
    case "stage-clear":
      return relocate(
        observed.v1Next!,
        operation!,
        V1_NEXT,
        operation!,
        FENCE_STAGE,
        action,
        fault,
      );
    case "park-v2":
      return relocate(
        observed.sealed!,
        state,
        V2_SECRETS_DIRNAME,
        operation!,
        V2_PREVIOUS,
        action,
        fault,
      );
    case "retire-v1":
    case "retire-v2": {
      const isV1 = action === "retire-v1";
      const survivor = isV1 ? observed.sealed! : observed.legacy!;
      const verified = await scanDurableRecords(survivor, isV1 ? key : undefined, (file) =>
        file.sync("retirement-survivor", fault),
      );
      if (
        !journal ||
        !("cleanupManifestDigest" in journal) ||
        manifestDigest(verified) !== journal.cleanupManifestDigest
      )
        throw new SecretStoreTransitionError("manifest_mismatch");
      return retireDirectory(
        state,
        (isV1 ? observed.v1Previous : observed.v2Previous)!,
        isV1 ? V1_PREVIOUS : V2_PREVIOUS,
        operation!,
        journal as Extract<SecretStoreJournal, { cleanupOperationId: string }>,
        fault,
        survivorCheck(survivor, isV1 ? key : undefined, verified),
        isV1 ? undefined : key,
      );
    }
    case "remove-parked-fence":
      return unlink(observed.fenceStage!, "retirement-fence", fault);
    case "finish-v2-cleanup":
    case "finish-legacy-cleanup":
      await finishOperation(state, observed, fault);
      await publishJournal(
        state,
        marker,
        action === "finish-v2-cleanup"
          ? { version: 1, phase: "v2", keyId: key!.id }
          : { version: 1, phase: "legacy" },
        fault,
      );
      return;
    case "legacy":
    case "v2":
      return;
  }
}

type TransitionInput = MigrationPaths & {
  readonly command: Transition | "recover" | "startup-cleanup";
  readonly lease: { readonly mode: "exclusive" | "shared"; assertHeld(stateDir: string): void };
  readonly previousBuild?: string;
  readonly storage?: StorageProof;
  readonly fault?: DiskBoundary;
};

export const runSecretStoreTransition = (input: TransitionInput) => runTransition(input);

async function runTransition(
  input: TransitionInput,
  admittedStorage?: ReturnType<typeof holdConversionStorage>,
) {
  if (input.lease.mode !== "exclusive") throw new SecretStoreTransitionError("layout_recovery");
  input.lease.assertHeld(input.stateDir);
  const fault: StoreBoundary = (boundary) => {
    fault.stage = boundary;
    fault.cut = true;
    input.signal?.throwIfAborted();
    input.fault?.(boundary);
    input.signal?.throwIfAborted();
    fault.cut = false;
  };
  const direction =
    input.command === "upgrade" || input.command === "downgrade" ? input.command : undefined;
  using lifetime = new DisposableStack();
  const storage = admittedStorage ?? lifetime.use(holdProbedStorage(input));
  const home = storage?.home ?? lifetime.use(withHome(input));
  fault.state = home.state;
  fault.inspect = async (scope) => {
    input.signal?.throwIfAborted();
    input.lease.assertHeld(input.stateDir);
    const reopened = scope.use(withHome(input));
    if (!sameEntry(home.base, reopened.base) || !sameEntry(home.state, reopened.state))
      throw new SecretStoreTransitionError("identity_mismatch");
    reopened.base.maintenance = reopened.state.maintenance = fault;
    const fresh = await observe(reopened, scope);
    if (
      typeof fresh.action !== "string" ||
      !sameEntry(fault.key, fresh.key?.key) ||
      fault.key?.id !== fresh.key?.key?.id ||
      fault.key?.file.stat.ctimeNs !== fresh.key?.file?.stat.ctimeNs
    )
      throw new SecretStoreTransitionError("identity_mismatch");
    const mount = home.base.native.storeMount(home.base.fd).id;
    for (const item of [reopened.state, fresh.key?.file, fresh.marker, fresh.next])
      if (item) checkOperand(reopened.base, mount, item, false);
    return fresh;
  };
  home.base.maintenance = home.state.maintenance = fault;
  let entered = false;
  let swept = false;
  for (;;) {
    using scope = new DisposableStack();
    input.lease.assertHeld(input.stateDir);
    let observed: Observed;
    try {
      observed = await observe(home, scope);
    } catch (cause) {
      throw new SecretStoreTransitionError(diskReason(cause));
    }
    fault.control = markerProof(observed.marker);
    fault.key = observed.key?.key;
    const { phase, action, keyId, recordTemp } = observed;
    if (typeof action !== "string") throw new SecretStoreTransitionError(action.refuse);
    if (
      input.command === "startup-cleanup" &&
      !["absent", "legacy_cleanup", "v2_cleanup", "v2", "legacy"].includes(phase)
    ) {
      throw new SecretStoreTransitionError("layout_recovery");
    }
    fault.stage = action;
    const failed = async (cause: unknown): Promise<never> => {
      if (fault.cut || input.signal?.aborted) throw cause;
      const describe = (cause: unknown) =>
        cause instanceof SecretStoreTransitionError && cause.outcome
          ? cause
          : maintenanceFailure(cause, fault.stage ?? action, "interrupted");
      const error = describe(cause);
      let outcome = error.outcome;
      let detail = `${phase} ${action} ${error.detail}.`;
      try {
        const fresh = await fault.inspect!(scope);
        if (
          outcome !== "indeterminate" &&
          (error.reason === "unreadable_image" || error.reason === "unsupported_filesystem") &&
          (await fault.settlePrepare?.(fresh))
        )
          outcome = "aborted";
        if (fresh.key?.key) detail += " Key retained.";
      } catch (secondary) {
        if (fault.verifyAbort) {
          outcome = "interrupted";
          detail += ` Abort stopped at ${fault.cut || input.signal?.aborted ? fault.stage : describe(secondary).detail}.`;
        }
      }
      if (swept) detail += " Owned scratch sweep completed.";
      throw new SecretStoreTransitionError(error.reason, detail, outcome);
    };
    if (action === "legacy" || action === "v2") {
      if (
        direction !== undefined &&
        !entered &&
        (direction === "upgrade" ? action !== "legacy" : action !== "v2")
      ) {
        throw new SecretStoreTransitionError(
          direction === "upgrade" ? "already_sealed" : "already_legacy",
        );
      }
      if (action === "v2" && recordTemp === "owned") {
        try {
          sweepSealedRecordTemps(observed.sealed!, keyId!);
          swept = true;
        } catch (cause) {
          return await failed(cause);
        }
      }
      if (direction === undefined || entered) return { phase, action, keyId };
      await beginTransition(storage!, observed, direction, input.previousBuild, fault).catch(
        failed,
      );
      delete fault.settlePrepare;
      entered = true;
    } else {
      if (direction !== undefined && !entered)
        throw new SecretStoreTransitionError("layout_recovery");
      await execute(home, observed, fault).catch(failed);
    }
  }
}

const withMaintenanceTask = Effect.fn("SecretStoreMigration.withMaintenanceTask")(function* <A>(
  run: (signal: AbortSignal) => Promise<A>,
  abort = new AbortController(),
) {
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      const result = run(abort.signal).then(
        (value) => ({ value }) as const,
        (cause: unknown) =>
          ({
            failure:
              cause instanceof SecretStoreTransitionError
                ? cause
                : new SecretStoreTransitionError(diskReason(cause)),
          }) as const,
      );
      return { abort, result };
    }),
    ({ result }) =>
      Effect.promise(() => result).pipe(
        Effect.flatMap((outcome) =>
          "failure" in outcome ? Effect.fail(outcome.failure) : Effect.succeed(outcome.value),
        ),
      ),
    ({ abort, result }) =>
      Effect.promise(async () => {
        abort.abort();
        await result;
      }),
  );
});

export const runAdmittedSecretStoreTransition = Effect.fn(
  "SecretStoreMigration.runAdmittedTransition",
)(function* <E = never>(
  input: TransitionInput & {
    readonly lease: SecretStoreAdmission.SecretStoreLayoutLeaseWitness;
    readonly beforePrepare?: Effect.Effect<void, E>;
  },
) {
  const abort = yield* Effect.sync(() => new AbortController());
  const storage = yield* Effect.acquireRelease(
    Effect.try({
      try: () => holdProbedStorage({ ...input, signal: abort.signal }),
      catch: (cause) => new SecretStoreTransitionError(diskReason(cause)),
    }),
    (held) => Effect.sync(() => held?.[Symbol.dispose]()),
  );
  if (input.beforePrepare) yield* input.beforePrepare;
  const run = (signal: AbortSignal) => runTransition({ ...input, signal }, storage);
  return yield* withMaintenanceTask(run, abort);
}, Effect.scoped);

export const finishOwnedSecretStoreCleanup = Effect.fn("SecretStoreMigration.finishOwnedCleanup")(
  function* (paths: MigrationPaths) {
    const { status } = classifySecretStoreLayout(paths.stateDir, paths.baseDir);
    if (status !== "legacy_cleanup" && status !== "v2_cleanup") return;
    const platform = yield* HostProcess.Platform;
    yield* Effect.try({
      try: () => checkCoordinationBirth(paths.stateDir),
      catch: (cause) =>
        new SecretStoreAdmission.SecretStoreAdmissionError({
          ...paths,
          reason: startupReason(diskReason(cause)),
        }),
    });
    const lease = yield* SecretStoreAdmission.acquireLayoutAdmission({
      ...paths,
      mode: "exclusive",
      busyTimeoutMs: 0,
      createIfMissing: true,
      purpose: "maintenance",
    });
    yield* runAdmittedSecretStoreTransition({
      ...paths,
      platform,
      lease,
      command: "startup-cleanup",
    }).pipe(
      Effect.mapError(
        (cause) =>
          new SecretStoreAdmission.SecretStoreAdmissionError({
            baseDir: paths.baseDir,
            stateDir: paths.stateDir,
            reason: startupReason(cause.reason),
          }),
      ),
    );
  },
  Effect.scoped,
);

export const verifyAdmittedSecretStoreAtStartup = Effect.fn(
  "SecretStoreMigration.verifyAdmittedStartup",
)(function* (paths: MigrationPaths, lease: SecretStoreAdmission.SecretStoreLayoutLeaseWitness) {
  const layout = classifySecretStoreLayout(paths.stateDir, paths.baseDir);
  if (layout.status === "legacy") return;
  const refusal = SecretStoreAdmission.layoutAdmissionRefusal(layout, "stable");
  if (refusal !== undefined) {
    return yield* new SecretStoreAdmission.SecretStoreAdmissionError({
      baseDir: paths.baseDir,
      stateDir: paths.stateDir,
      reason: refusal,
    });
  }
  const keyId = layout.keyId!;
  const platform = yield* HostProcess.Platform;
  yield* withStoreWriter(lease, (writer) =>
    withMaintenanceTask(async (signal) => {
      writer.assertHeld(paths.stateDir);
      using home = withHome({ ...paths, platform, signal });
      using scope = new DisposableStack();
      const observed = await observe(home, scope);
      if (observed.action !== "v2") {
        const reason =
          typeof observed.action === "object" ? observed.action.refuse : "layout_recovery";
        throw new SecretStoreTransitionError(reason);
      }
      if (observed.recordTemp === "owned") sweepSealedRecordTemps(observed.sealed!, keyId);
    }),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new SecretStoreAdmission.SecretStoreAdmissionError({
          baseDir: paths.baseDir,
          stateDir: paths.stateDir,
          reason:
            cause instanceof SecretStoreLockError ? cause.reason : startupReason(cause.reason),
        }),
    ),
  );
});

function startupReason(reason: MigrationReason): SecretStoreAdmission.SecretStoreAdmissionReason {
  return conversionOnlyReason(reason) ? "layout_recovery" : reason;
}
