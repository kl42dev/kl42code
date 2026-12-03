// @effect-diagnostics nodeBuiltinImport:off - Offline maintenance owns the durable protocol and directory descriptors.
import * as NodeCrypto from "node:crypto";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import {
  openSealedStoreRecord,
  openSealedRecordTemp,
  sweepAdmittedRecordTemps,
} from "./ServerSecretStore.ts";
import * as SecretStoreAdmission from "./SecretStoreAdmission.ts";
import { SecretStoreLockError } from "./SecretStoreLock.ts";
import { isSkillTreeNativeError } from "../skills/skillTreeNative.ts";
import {
  createLocalKey,
  discardLocalKeyTemp,
  observeLocalKey,
  type LocalKey,
} from "./LocalKeyStore.ts";
import {
  authenticateRecord,
  fingerprintClearRecord,
  isRecordBasename,
  manifestDigest,
  sealRecord,
  isSecretStoreFormatError,
  type RecordFingerprint,
} from "./SecretStoreFormat.ts";
import {
  openSecretStoreHome,
  openSecretStoreBase,
  sameIdentity,
  isSecretStoreDiskError,
  type OpenSecretStoreHome,
  type SecretStoreFileIdentity,
  type StoreBoundary,
  type StoreDirectory,
  type StoreFile,
} from "./secretStoreFiles.ts";
import {
  classifySecretStoreLayout,
  decodeSecretStoreJournal,
  LEGACY_SECRETS_DIRNAME,
  MAX_LAYOUT_MARKER_BYTES,
  recoveryPhase,
  resolveStateDirectory,
  RESTORE_JOURNAL_FILENAME,
  SECRET_STORE_FENCE,
  SECRET_STORE_LAYOUT_FILENAME,
  SECRET_STORE_LAYOUT_NEXT_FILENAME,
  SECRET_STORE_PLAN_TRANSITION_DIR,
  SECRET_STORE_TRANSITION_DIR,
  V2_SECRETS_DIRNAME,
  type CommitSecretStoreJournal,
  type PrepareSecretStoreJournal,
  type RetirementProof,
  type SecretStoreJournal,
} from "./secretStoreLayout.ts";
import {
  decideSecretStoreRecovery,
  type ObservedEntry,
  type RecoveryAction,
  type RecoveryDisk,
  type RecoveryPhase,
  type RecoveryRefusal,
} from "./secretStoreRecovery.ts";
import {
  matchesFirstPrepareWrite,
  matchesStoreWrite,
  ownsSecretStoreTemp,
  serializeStoreJournal,
} from "./secretStoreTemp.ts";

const V2_NEXT = "v2.next";
const V1_NEXT = "v1.next";
const V1_PREVIOUS = "v1.previous";
const V2_PREVIOUS = "v2.previous";
const FENCE_STAGE = "v2.fence";
const FENCE_BYTES = Buffer.from(SECRET_STORE_FENCE);

type MigrationPaths = {
  readonly baseDir: string;
  readonly stateDir: string;
  readonly platform?: NodeJS.Platform;
  readonly architecture?: NodeJS.Architecture;
  readonly signal?: AbortSignal;
};
type MigrationReason =
  | RecoveryRefusal
  | "unsafe_home"
  | "unsupported_filesystem"
  | "already_sealed"
  | "already_legacy"
  | "layout_recovery"
  | "disk_io"
  | "disk_full";

// @effect-diagnostics-next-line extendsNativeError:off -- The raw filesystem protocol also runs without an Effect runtime.
export class SecretStoreTransitionError extends Error {
  readonly _tag = "SecretStoreTransitionError";

  readonly reason: MigrationReason;

  constructor(reason: MigrationReason) {
    super(`Secret-store maintenance refused (${reason}).`);
    this.reason = reason;
  }
}

export function diskReason(cause: unknown): MigrationReason {
  if (isSecretStoreFormatError(cause)) return "record_corrupt";
  if (cause instanceof SecretStoreTransitionError) return cause.reason;
  if (isSecretStoreDiskError(cause)) {
    if (cause.reason === "unsafe_image") return "unexpected_artifact";
    if (cause.reason === "already_exists") return "conflicting_paths";
    return cause.reason;
  }
  if (typeof cause === "object" && cause !== null && "code" in cause) {
    if (cause.code === "EACCES" || cause.code === "EPERM") return "unreadable_image";
    if (cause.code === "ENOSPC" || cause.code === "EDQUOT") return "disk_full";
  }
  if (isSkillTreeNativeError(cause)) {
    if (cause.reason === "unsupported" || cause.reason === "cross-device")
      return "unsupported_filesystem";
    if (cause.reason === "exists") return "conflicting_paths";
    if (cause.reason === "changed") return "identity_mismatch";
  }
  return "disk_io";
}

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
    const reason = diskReason(cause);
    throw new SecretStoreTransitionError(reason === "unexpected_artifact" ? "unsafe_home" : reason);
  }
}

function readJournal(parent: StoreDirectory, name: string, scope: DisposableStack) {
  const stat = parent.statAt(name);
  if (stat === null) return undefined;
  parent.requireExactName(name);
  const file = scope.use(parent.file(name, stat));
  const bytes = file.readBounded(MAX_LAYOUT_MARKER_BYTES);
  return { file, bytes, journal: decodeSecretStoreJournal(bytes) };
}

function observeStoreEntry<A>(read: () => A) {
  try {
    return { entry: read(), invalid: false };
  } catch (cause) {
    if (
      isSecretStoreDiskError(cause) &&
      (cause.reason === "unsafe_image" || cause.reason === "unexpected_artifact")
    ) {
      return { entry: undefined, invalid: true };
    }
    throw cause;
  }
}

function publishJournal(
  state: StoreDirectory,
  prior: StoreFile | undefined,
  journal: SecretStoreJournal,
  fault: StoreBoundary,
  boundary: string = recoveryPhase(journal),
) {
  const bytes = serializeStoreJournal(journal);
  if (decodeSecretStoreJournal(bytes) === null || bytes.length > MAX_LAYOUT_MARKER_BYTES) {
    throw new SecretStoreTransitionError("invalid_journal");
  }
  using next = state.createFile(SECRET_STORE_LAYOUT_NEXT_FILENAME);
  next.writeTemporaryBytes(bytes, `${boundary}-marker`, fault);
  next.sync(`${boundary}-marker`, fault);
  fault(`${boundary}:before-rename`);
  next.assertAttached();
  prior?.assertUnchanged();
  state.native.rename(
    state.fd,
    next.name,
    state.fd,
    SECRET_STORE_LAYOUT_FILENAME,
    prior === undefined ? "exclusive" : "plain",
  );
  fault(`${boundary}:after-rename`);
  state.sync(`${boundary}-marker-parent`, fault);
}

type RecordProof = RecordFingerprint & {
  readonly identity: SecretStoreFileIdentity;
  readonly modified: bigint;
  readonly changed: bigint;
  readonly mode: bigint;
};

function recordFile(directory: StoreDirectory, name: string, sealed: boolean) {
  const stat = directory.statAt(name);
  if (!isRecordBasename(name) || stat === null)
    throw new SecretStoreTransitionError("unexpected_artifact");
  return sealed
    ? openSealedStoreRecord(directory, name, stat)
    : directory.file(name, stat, "trusted");
}

async function scanRecords(
  directory: StoreDirectory,
  key?: LocalKey,
  onOwnedTemp?: () => void,
): Promise<ReadonlyArray<RecordProof>> {
  const records = [];
  for (const name of directory.names().sort()) {
    if (key !== undefined && onOwnedTemp !== undefined && !isRecordBasename(name)) {
      using scratch = openSealedRecordTemp(directory, name, key.id);
      if (scratch !== undefined) onOwnedTemp();
      continue;
    }
    using file = recordFile(directory, name, key !== undefined);
    const fingerprint =
      key === undefined
        ? await fingerprintClearRecord(name, file.source())
        : await authenticateRecord(key, name, file.source());
    file.assertUnchanged();
    records.push({
      ...fingerprint,
      identity: file.identity,
      modified: file.stat.mtimeNs,
      changed: file.stat.ctimeNs,
      mode: file.stat.mode,
    });
  }
  directory.assertAttached();
  return records;
}

function sameTimes(left: ReadonlyArray<RecordProof>, right: ReadonlyArray<RecordProof>) {
  return (
    left.length === right.length &&
    left.every(
      (record, index) =>
        record.basename === right[index]?.basename && record.modified === right[index].modified,
    )
  );
}

function observeDirectory(
  parent: StoreDirectory | undefined,
  name: string,
  scope: DisposableStack,
  trusted = false,
) {
  if (parent === undefined) return { entry: { kind: "absent" } satisfies ObservedEntry };
  const stat = parent.statAt(name);
  if (stat === null) return { entry: { kind: "absent" } satisfies ObservedEntry };
  if (stat.kind !== "directory")
    return { entry: { kind: "other", identity: "verified" } satisfies ObservedEntry };
  const directory = scope.use(parent.directory(name, trusted ? "trusted" : "private")!);
  return { directory, entry: { kind: "directory", identity: "verified" } satisfies ObservedEntry };
}

function observeFence(
  parent: StoreDirectory,
  name: string,
  scope: DisposableStack,
  allowPrefix: boolean,
) {
  const stat = parent.statAt(name);
  if (stat === null || stat.kind === "directory") return undefined;
  if (stat.kind !== "file")
    return { entry: { kind: "other", identity: "verified" } satisfies ObservedEntry };
  parent.requireExactName(name);
  const file = scope.use(parent.file(name, stat));
  if (file.stat.size > BigInt(FENCE_BYTES.length)) {
    return { file, entry: { kind: "other", identity: "verified" } satisfies ObservedEntry };
  }
  const bytes = file.readBounded(FENCE_BYTES.length);
  const exact = bytes.equals(FENCE_BYTES);
  const partial =
    allowPrefix &&
    ownsSecretStoreTemp(file.name, FENCE_STAGE, file.stat, parent.stat.uid, () =>
      matchesStoreWrite(bytes, FENCE_BYTES),
    );
  const entry = exact
    ? ({ kind: "fence", identity: "verified", digest: "verified" } as const)
    : ({ kind: partial ? "file" : "other", identity: "verified" } as const);
  return { file, entry };
}

function verifyIdentity(
  entry: ObservedEntry,
  observed: SecretStoreFileIdentity,
  expected?: SecretStoreFileIdentity,
): ObservedEntry {
  return expected === undefined || sameIdentity(observed, expected)
    ? entry
    : { ...entry, identity: "changed" };
}

type Image = ReturnType<typeof observeDirectory>;

async function verifyImage(
  image: Image,
  expected: SecretStoreFileIdentity,
  digest: string,
  key?: LocalKey,
  retirement?: RetirementProof,
) {
  if (image.directory === undefined) return { entry: image.entry, records: undefined };
  const entry = verifyIdentity(image.entry, image.directory.identity, expected);
  if (entry.identity === "changed") return { entry, records: undefined };
  if (retirement !== undefined) {
    const raw = await scanRecords(image.directory);
    const [remaining] = retirementDigests(raw);
    const matches =
      sameIdentity(image.directory.identity, retirement.directory) &&
      (remaining === retirement.digest || remaining === retirement.nextDigest);
    return {
      entry: { ...entry, digest: matches ? "verified" : "mismatch" } satisfies ObservedEntry,
      records: undefined,
    };
  }
  try {
    const records = await scanRecords(image.directory, key);
    return {
      entry: {
        ...entry,
        digest: manifestDigest(records) === digest ? "verified" : "mismatch",
      } satisfies ObservedEntry,
      records,
    };
  } catch (cause) {
    if (!isSecretStoreFormatError(cause)) throw cause;
    return { entry: { ...entry, digest: "corrupt" } satisfies ObservedEntry, records: undefined };
  }
}

const retirementEmpty = sha256("t3/server-secret-store/retirement/v1\0");

function sha256(value: string) {
  return `sha256:${NodeCrypto.createHash("sha256").update(value).digest("hex")}`;
}

function retirementDigests(records: ReadonlyArray<RecordProof>) {
  const digests = [retirementEmpty];
  let suffix = retirementEmpty;
  for (const record of records.toReversed()) {
    suffix = sha256(
      JSON.stringify([
        record.basename,
        record.identity.device,
        record.identity.inode,
        record.clearSize,
        record.clearDigest,
        record.modified.toString(),
        record.mode.toString(),
        suffix,
      ]),
    );
    digests.push(suffix);
  }
  return digests.reverse();
}

function operationIdOf(journal: SecretStoreJournal | undefined) {
  if (journal === undefined) return undefined;
  if ("operationId" in journal) return journal.operationId;
  if ("cleanupOperationId" in journal) return journal.cleanupOperationId;
  return undefined;
}

type TempProof = {
  readonly legacy: Image;
  readonly sealed: Image;
  readonly v1Next: Image;
  readonly v2Next: Image;
  readonly fence?: StoreFile | undefined;
  readonly fenceStage?: StoreFile | undefined;
  readonly retiree?: StoreDirectory | undefined;
  readonly operation?: StoreDirectory | undefined;
  readonly key?: LocalKey | undefined;
};

function formCommit(
  prepare: PrepareSecretStoreJournal,
  source: StoreDirectory,
  candidate: StoreDirectory,
  operation: StoreDirectory,
  key: LocalKey,
  manifest: string,
  fence: StoreFile | undefined,
): CommitSecretStoreJournal {
  const { retirement: _retirement, candidateDir: _candidateDir, ...fields } = prepare;
  return {
    ...fields,
    phase: prepare.phase === "upgrade_prepare" ? "upgrade_commit" : "downgrade_commit",
    operationDir: operation.identity,
    manifestDigest: manifest,
    candidateDir: candidate.identity,
    sourceDir: source.identity,
    keyFile: key.identity,
    ...(prepare.phase === "upgrade_prepare" ? {} : { fenceFile: fence!.identity }),
  };
}

function formCleanup(commit: CommitSecretStoreJournal, isV2: boolean, fence: StoreFile) {
  return {
    version: 1,
    phase: isV2 ? "v2" : "legacy",
    keyId: commit.keyId,
    cleanupOperationId: commit.operationId,
    cleanupManifestDigest: commit.manifestDigest,
    keyFile: commit.keyFile,
    sourceDir: commit.sourceDir,
    candidateDir: commit.candidateDir,
    operationDir: commit.operationDir,
    fenceFile: fence.identity,
  } as const;
}

function formRetirement(
  directory: StoreDirectory,
  digests: ReadonlyArray<string>,
  index: number,
): RetirementProof {
  return {
    directory: directory.identity,
    digest: digests[index]!,
    ...(index + 1 < digests.length ? { nextDigest: digests[index + 1]! } : {}),
  };
}

async function canDiscardMarkerTemp(
  journal: SecretStoreJournal | undefined,
  bytes: Buffer,
  action: RecoveryAction,
  proof: TempProof,
): Promise<boolean> {
  const { key, operation, fence, fenceStage, retiree } = proof;
  if (typeof action !== "string") return false;
  if (bytes.length === 0) return true;
  const matches = (expected: SecretStoreJournal) =>
    matchesStoreWrite(bytes, serializeStoreJournal(expected));
  const couldWritePhase = (phase: SecretStoreJournal["phase"]) => {
    const header = Buffer.from(`{"version":1,"phase":"${phase}"`);
    return matchesStoreWrite(bytes.subarray(0, header.length), header);
  };
  if (action === "legacy" || action === "v2") {
    return matchesFirstPrepareWrite(
      bytes,
      action === "legacy" ? "upgrade_prepare" : "downgrade_prepare",
      key?.id,
    );
  }
  if (key === undefined || journal === undefined) return false;
  if (
    (action === "abort-upgrade" || action === "finish-legacy-cleanup") &&
    operation === undefined
  ) {
    return matches({ version: 1, phase: "legacy" });
  }
  if ((action === "abort-downgrade" || action === "finish-v2-cleanup") && operation === undefined) {
    return matches({ version: 1, phase: "v2", keyId: key.id });
  }
  if (action === "commit-v2" || action === "commit-legacy") {
    const isV2 = action === "commit-v2";
    return matches(
      formCleanup(journal as CommitSecretStoreJournal, isV2, (isV2 ? fence : fenceStage)!),
    );
  }
  if (action === "abort-upgrade" || action === "abort-downgrade") {
    const prepare = journal as PrepareSecretStoreJournal;
    if (operation === undefined) return false;
    const upgrading = action === "abort-upgrade";
    const candidate = (upgrading ? proof.v2Next : proof.v1Next).directory;
    if (prepare.operationDir === undefined) {
      return matches({ ...prepare, operationDir: operation.identity });
    }
    if (candidate === undefined) return false;
    if (prepare.candidateDir === undefined)
      return matches({ ...prepare, candidateDir: candidate.identity });
    if (
      couldWritePhase(prepare.phase) &&
      matches({
        ...prepare,
        retirement: formRetirement(candidate, retirementDigests(await scanRecords(candidate)), 0),
      })
    )
      return true;
    if (
      !couldWritePhase(upgrading ? "upgrade_commit" : "downgrade_commit") ||
      prepare.retirement !== undefined
    )
      return false;
    const source = (upgrading ? proof.legacy : proof.sealed).directory!;
    const original = await scanRecords(source, upgrading ? undefined : key);
    const copy = await scanRecords(candidate, upgrading ? key : undefined);
    const digest = manifestDigest(original);
    return (
      digest === manifestDigest(copy) &&
      sameTimes(original, copy) &&
      matches(formCommit(prepare, source, candidate, operation, key, digest, fence))
    );
  }
  if (
    (action === "retire-v1" || action === "retire-v2") &&
    "cleanupOperationId" in journal &&
    retiree !== undefined
  ) {
    return matches({
      ...journal,
      retirement: formRetirement(retiree, retirementDigests(await scanRecords(retiree)), 0),
    });
  }
  return false;
}

type Observed = {
  readonly phase: RecoveryPhase | "unavailable";
  readonly action: RecoveryAction;
  readonly key?: ReturnType<typeof observeLocalKey> | undefined;
  readonly keyId?: string | undefined;
  readonly recordTemp?: "owned" | undefined;
  readonly journal?: SecretStoreJournal | undefined;
  readonly marker?: StoreFile | undefined;
  readonly next?: StoreFile | undefined;
  readonly root?: StoreDirectory | undefined;
  readonly operation?: StoreDirectory | undefined;
  readonly fence?: StoreFile | undefined;
  readonly fenceStage?: StoreFile | undefined;
  readonly legacy?: StoreDirectory | undefined;
  readonly sealed?: StoreDirectory | undefined;
  readonly v1Next?: StoreDirectory | undefined;
  readonly v2Next?: StoreDirectory | undefined;
  readonly v1Previous?: StoreDirectory | undefined;
  readonly v2Previous?: StoreDirectory | undefined;
};

async function observe(home: OpenSecretStoreHome, scope: DisposableStack): Promise<Observed> {
  const { state } = home;
  if (state.statAt(RESTORE_JOURNAL_FILENAME) !== null) {
    return {
      phase: "unavailable",
      action: decideSecretStoreRecovery("absent", { restoreJournal: "present" }),
    };
  }
  const { entry: marker, invalid: markerInvalid } = observeStoreEntry(() =>
    readJournal(state, SECRET_STORE_LAYOUT_FILENAME, scope),
  );
  if (markerInvalid || marker?.journal === null) {
    return {
      phase: "unavailable",
      action: decideSecretStoreRecovery("absent", { marker: "invalid" }),
    };
  }
  const journal = marker?.journal ?? undefined;
  const phase = recoveryPhase(journal);
  const { entry: next, invalid: nextInvalid } = observeStoreEntry(() =>
    readJournal(state, SECRET_STORE_LAYOUT_NEXT_FILENAME, scope),
  );
  const keyId = journal !== undefined && "keyId" in journal ? journal.keyId : undefined;
  const keyFile = journal !== undefined && "keyFile" in journal ? journal.keyFile : undefined;
  const key = scope.use(observeLocalKey(home, keyId, keyFile));
  const operationId = operationIdOf(journal);
  const { entry: root, invalid: rootInvalid } = observeStoreEntry(() =>
    scope.use(state.directory(SECRET_STORE_PLAN_TRANSITION_DIR)),
  );
  const { entry: operation, invalid: operationInvalid } = observeStoreEntry(() =>
    root === undefined || operationId === undefined
      ? undefined
      : scope.use(root.directory(operationId)),
  );
  const operationProof =
    journal !== undefined && "operationDir" in journal ? journal.operationDir : undefined;
  const operationNames = operation?.names() ?? [];
  const namespace =
    state.statAt(SECRET_STORE_TRANSITION_DIR) !== null
      ? "obsolete"
      : rootInvalid || operationInvalid
        ? "unsafe"
        : root === undefined
          ? undefined
          : operationId === undefined
            ? "stray"
            : root.names().some((name) => name !== operationId) ||
                operationNames.some(
                  (name) =>
                    ![V1_NEXT, V2_NEXT, V1_PREVIOUS, V2_PREVIOUS, FENCE_STAGE].includes(name),
                )
              ? "unexpected_members"
              : undefined;
  const fence = observeFence(state, LEGACY_SECRETS_DIRNAME, scope, false);
  const legacy = observeDirectory(state, LEGACY_SECRETS_DIRNAME, scope, true);
  const sealed = observeDirectory(state, V2_SECRETS_DIRNAME, scope);
  const v2Next = observeDirectory(operation, V2_NEXT, scope);
  const v1Next = observeDirectory(operation, V1_NEXT, scope);
  const v1Previous = observeDirectory(operation, V1_PREVIOUS, scope, true);
  const v2Previous = observeDirectory(operation, V2_PREVIOUS, scope);
  const { entry: fenceStage, invalid: fenceStageInvalid } = observeStoreEntry(() =>
    operation === undefined
      ? undefined
      : observeFence(operation, FENCE_STAGE, scope, phase === "upgrade_commit"),
  );
  const retirement =
    journal !== undefined && "retirement" in journal ? journal.retirement : undefined;

  let disk: RecoveryDisk = {
    legacy: fence?.entry ?? legacy.entry,
    sealed: sealed.entry,
    v2Next: v2Next.entry,
    v1Next: v1Next.entry,
    v1Previous: v1Previous.entry,
    v2Previous: v2Previous.entry,
    operation: operation !== undefined,
    key: key.entry,
    ...(namespace === undefined ? {} : { namespace }),
    ...(operation !== undefined &&
    operationProof !== undefined &&
    !sameIdentity(operation.identity, operationProof)
      ? { operationProof: "changed" as const }
      : operationProof === undefined && operationNames.length !== 0
        ? { operationProof: "unbound_nonempty" as const }
        : {}),
    ...(retirement === undefined
      ? {}
      : {
          retirement:
            retirement.digest === retirementEmpty || retirement.nextDigest === retirementEmpty
              ? ("complete" as const)
              : ("pending" as const),
        }),
    ...(nextInvalid ? { markerTemp: "foreign" as const } : {}),
    ...(key.temp === undefined ? {} : { keyTemp: key.temp }),
    ...(fenceStageInvalid || (fenceStage === undefined && operationNames.includes(FENCE_STAGE))
      ? { fenceStage: { kind: "other" as const } }
      : fenceStage === undefined
        ? {}
        : { fenceStage: fenceStage.entry }),
  };
  if (
    journal !== undefined &&
    "sourceDir" in journal &&
    key.key !== undefined &&
    key.entry.identity === "verified"
  ) {
    const upgrade = phase === "upgrade_commit" || phase === "v2_cleanup";
    const cleanup = "cleanupOperationId" in journal;
    const digest = cleanup ? journal.cleanupManifestDigest : journal.manifestDigest;
    const clearIdentity = upgrade ? journal.sourceDir : journal.candidateDir;
    const sealedIdentity = upgrade ? journal.candidateDir : journal.sourceDir;
    const checkedLegacy = await verifyImage(legacy, clearIdentity, digest);
    const checkedSealed = await verifyImage(sealed, sealedIdentity, digest, key.key);
    const checkedV1Previous = await verifyImage(
      v1Previous,
      clearIdentity,
      digest,
      undefined,
      retirement,
    );
    const checkedV2Previous = await verifyImage(
      v2Previous,
      sealedIdentity,
      digest,
      key.key,
      retirement,
    );
    const checkedV1Next = await verifyImage(v1Next, clearIdentity, digest);
    const checkedV2Next = await verifyImage(v2Next, sealedIdentity, digest, key.key);
    const clear = checkedLegacy.records ?? checkedV1Previous.records ?? checkedV1Next.records;
    const encrypted = checkedSealed.records ?? checkedV2Previous.records ?? checkedV2Next.records;
    disk = {
      ...disk,
      legacy:
        fence?.file !== undefined
          ? verifyIdentity(fence.entry, fence.file.identity, journal.fenceFile)
          : (fence?.entry ?? checkedLegacy.entry),
      sealed: checkedSealed.entry,
      v1Previous: checkedV1Previous.entry,
      v2Previous: checkedV2Previous.entry,
      v1Next: checkedV1Next.entry,
      v2Next: checkedV2Next.entry,
      ...(fenceStage?.file === undefined
        ? {}
        : {
            fenceStage: verifyIdentity(
              fenceStage.entry,
              fenceStage.file.identity,
              journal.fenceFile,
            ),
          }),
    };
    if (
      clear !== undefined &&
      encrypted !== undefined &&
      !sameTimes(clear, encrypted) &&
      manifestDigest(clear) === digest &&
      manifestDigest(encrypted) === digest
    ) {
      disk = { ...disk, times: "mismatch" };
    }
  } else if (journal !== undefined && "operationId" in journal && !("sourceDir" in journal)) {
    const candidateName = phase === "upgrade_prepare" ? "v2Next" : "v1Next";
    const candidate = candidateName === "v2Next" ? v2Next : v1Next;
    if (candidate.directory !== undefined) {
      if (journal.candidateDir === undefined && candidate.directory.names().length !== 0) {
        disk = { ...disk, candidateProof: "unbound_nonempty" };
      }
      if (
        journal.candidateDir !== undefined &&
        !sameIdentity(candidate.directory.identity, journal.candidateDir)
      ) {
        disk = { ...disk, candidateProof: "changed" };
      }
      if (journal.candidateDir !== undefined && retirement !== undefined) {
        const checked = await verifyImage(
          candidate,
          journal.candidateDir,
          retirement.digest,
          undefined,
          retirement,
        );
        disk = { ...disk, [candidateName]: checked.entry };
      }
    }
  }

  let action = decideSecretStoreRecovery(phase, disk);
  let recordTemp: "owned" | undefined;
  if (
    (action === "v2" || action === "abort-downgrade") &&
    key.key !== undefined &&
    sealed.directory !== undefined
  ) {
    try {
      await scanRecords(
        sealed.directory,
        key.key,
        action === "v2"
          ? () => {
              recordTemp = "owned";
            }
          : undefined,
      );
    } catch (cause) {
      if (!isSecretStoreFormatError(cause)) throw cause;
      disk = { ...disk, sealed: { ...sealed.entry, digest: "corrupt" } };
      action = decideSecretStoreRecovery(phase, disk);
    }
  }
  if (next !== undefined) {
    const metadata = ownsSecretStoreTemp(
      next.file.name,
      SECRET_STORE_LAYOUT_NEXT_FILENAME,
      next.file.stat,
      state.stat.uid,
      () => true,
    );
    let owned = false;
    try {
      owned =
        metadata &&
        (await canDiscardMarkerTemp(journal, next.bytes, action, {
          legacy,
          sealed,
          v1Next,
          v2Next,
          fence: fence?.file,
          fenceStage: fenceStage?.file,
          operation,
          retiree: action === "retire-v1" ? v1Previous.directory : v2Previous.directory,
          key: key.key,
        }));
    } catch (cause) {
      if (!isSecretStoreFormatError(cause)) throw cause;
    }
    action = decideSecretStoreRecovery(phase, { ...disk, markerTemp: owned ? "owned" : "foreign" });
  }
  return {
    phase,
    action,
    key,
    keyId: keyId ?? key.key?.id,
    recordTemp,
    journal,
    marker: marker?.file,
    next: next?.file,
    root,
    operation,
    fence: fence?.file,
    fenceStage: fenceStage?.file,
    legacy: legacy.directory,
    sealed: sealed.directory,
    v1Next: v1Next.directory,
    v2Next: v2Next.directory,
    v1Previous: v1Previous.directory,
    v2Previous: v2Previous.directory,
  };
}

export async function statusSecretStore(paths: MigrationPaths) {
  try {
    if (resolveStateDirectory(paths.stateDir).status === "absent") {
      using base = openSecretStoreBase(
        paths.baseDir,
        paths.stateDir,
        paths.platform,
        paths.architecture,
        paths.signal,
      );
      using local = base === undefined ? undefined : observeLocalKey(base);
      const disk: RecoveryDisk =
        local === undefined
          ? {}
          : {
              key: local.entry,
              ...(local.temp === undefined ? {} : { keyTemp: local.temp }),
            };
      return { phase: "absent", action: decideSecretStoreRecovery("absent", disk) };
    }
    using home = withHome(paths);
    using scope = new DisposableStack();
    const { phase, action, keyId, journal, recordTemp } = await observe(home, scope);
    const previousBuild =
      journal !== undefined && "previousBuild" in journal ? journal.previousBuild : undefined;
    return {
      phase,
      action,
      keyId,
      previousBuild,
      ...(recordTemp === undefined ? {} : { recordTemp }),
    };
  } catch (cause) {
    return { phase: "unavailable", action: { refuse: diskReason(cause) } } as const;
  }
}

function relocate(
  entry: StoreDirectory | StoreFile,
  from: StoreDirectory,
  source: string,
  to: StoreDirectory,
  target: string,
  boundary: string,
  fault: StoreBoundary,
) {
  fault(`${boundary}:before-rename`);
  entry.assertAttached();
  to.assertAttached();
  from.native.rename(from.fd, source, to.fd, target, "exclusive");
  fault(`${boundary}:after-rename`);
  to.sync(`${boundary}-destination`, fault);
  from.sync(`${boundary}-source`, fault);
}

function unlink(file: StoreFile, boundary: string, fault: StoreBoundary) {
  fault(`${boundary}:before-unlink`);
  file.assertUnchanged();
  file.parent.native.unlink(file.parent.fd, file.name, "file");
  fault(`${boundary}:after-unlink`);
  file.parent.sync(`${boundary}-parent`, fault);
}

function removeEmpty(
  directory: StoreDirectory,
  name: string,
  parent: StoreDirectory,
  boundary: string,
  fault: StoreBoundary,
) {
  fault(`${boundary}:before-rmdir`);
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
  sealedKey?: LocalKey,
) {
  const records = await scanRecords(directory);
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
    publishJournal(state, marker!.file, next, fault, "retirement");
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
    unlink(file, "retirement-record", fault);
    index += 1;
  }
  if (records.length === 0 && retirement === undefined) {
    using markerScope = new DisposableStack();
    const marker = readJournal(state, SECRET_STORE_LAYOUT_FILENAME, markerScope);
    if (JSON.stringify(marker?.journal) !== JSON.stringify(expected)) {
      throw new SecretStoreTransitionError("identity_mismatch");
    }
    publishJournal(
      state,
      marker!.file,
      {
        ...journal,
        retirement: { directory: directory.identity, digest: retirementEmpty },
      },
      fault,
      "retirement",
    );
  }
  directory.sync("retirement-directory", fault);
  removeEmpty(directory, name, operation, "retirement-park", fault);
}

type Transition = "upgrade" | "downgrade";

async function beginTransition(
  home: OpenSecretStoreHome,
  observed: Observed,
  direction: Transition,
  previousBuild: string | undefined,
  fault: StoreBoundary,
) {
  const { state } = home;
  using scope = new DisposableStack();
  const upgrading = direction === "upgrade";
  const key = observed.key?.key ?? scope.use(createLocalKey(home, fault));
  const source = upgrading
    ? (observed.legacy ?? scope.use(state.directory(LEGACY_SECRETS_DIRNAME, "trusted", true))!)
    : observed.sealed!;
  const sourceRecords = await scanRecords(source, upgrading ? undefined : key);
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
  publishJournal(state, observed.marker, prepare, fault);

  const root = scope.use(state.directory(SECRET_STORE_PLAN_TRANSITION_DIR, "private", true))!;
  state.sync("transition-root-parent", fault);
  const operation = scope.use(root.directory(operationId, "private", true))!;
  root.sync("operation-directory", fault);
  const noteOperation = { ...prepare, operationDir: operation.identity };
  const prepared = () => readJournal(state, SECRET_STORE_LAYOUT_FILENAME, scope)!.file;
  publishJournal(state, prepared(), noteOperation, fault, "prepare-operation");
  const candidate = scope.use(operation.directory(upgrading ? V2_NEXT : V1_NEXT, "private", true))!;
  operation.sync("candidate-parent", fault);
  publishJournal(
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
  const manifest = manifestDigest(sourceRecords);
  const verified = await scanRecords(candidate, upgrading ? key : undefined);
  const original = await scanRecords(source, upgrading ? undefined : key);
  if (
    manifest !== manifestDigest(verified) ||
    manifest !== manifestDigest(original) ||
    !sameTimes(sourceRecords, verified) ||
    !sameTimes(sourceRecords, original)
  ) {
    throw new SecretStoreTransitionError("manifest_mismatch");
  }
  key.assertUnchanged();
  const commit = formCommit(
    noteOperation,
    source,
    candidate,
    operation,
    key,
    manifest,
    observed.fence,
  );
  publishJournal(state, prepared(), commit, fault);
}

function finishOperation(state: StoreDirectory, observed: Observed, fault: StoreBoundary) {
  if (observed.operation !== undefined) {
    removeEmpty(
      observed.operation,
      operationIdOf(observed.journal)!,
      observed.root!,
      "operation-retired",
      fault,
    );
  }
  if (observed.root !== undefined) {
    removeEmpty(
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
      const directory = upgrade ? observed.v2Next : observed.v1Next;
      if (directory !== undefined) {
        const prepare = journal as PrepareSecretStoreJournal;
        if (prepare.candidateDir === undefined) {
          if (directory.names().length !== 0) throw new SecretStoreTransitionError("proof_missing");
          publishJournal(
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
        );
        return;
      }
      finishOperation(state, observed, fault);
      publishJournal(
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
    case "park-v1":
      return relocate(
        observed.legacy!,
        state,
        LEGACY_SECRETS_DIRNAME,
        operation!,
        V1_PREVIOUS,
        action,
        fault,
      );
    case "stage-fence": {
      using fence = operation!.createFile(FENCE_STAGE);
      fence.writeTemporaryBytes(FENCE_BYTES, "upgrade-fence", fault);
      fence.sync("upgrade-fence", fault);
      operation!.sync("upgrade-fence-parent", fault);
      return;
    }
    case "complete-fence":
      return unlink(observed.fenceStage!, "partial-fence", fault);
    case "publish-fence":
      return relocate(
        observed.fenceStage!,
        operation!,
        FENCE_STAGE,
        state,
        LEGACY_SECRETS_DIRNAME,
        action,
        fault,
      );
    case "commit-v2":
    case "commit-legacy": {
      const commit = journal as CommitSecretStoreJournal;
      const isV2 = action === "commit-v2";
      publishJournal(
        state,
        marker,
        formCleanup(commit, isV2, (isV2 ? observed.fence : observed.fenceStage)!),
        fault,
      );
      return;
    }
    case "park-fence":
      return relocate(
        observed.fence!,
        state,
        LEGACY_SECRETS_DIRNAME,
        operation!,
        FENCE_STAGE,
        action,
        fault,
      );
    case "publish-v1":
      return relocate(
        observed.v1Next!,
        operation!,
        V1_NEXT,
        state,
        LEGACY_SECRETS_DIRNAME,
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
      return retireDirectory(
        state,
        (isV1 ? observed.v1Previous : observed.v2Previous)!,
        isV1 ? V1_PREVIOUS : V2_PREVIOUS,
        operation!,
        journal as Extract<SecretStoreJournal, { cleanupOperationId: string }>,
        fault,
        isV1 ? undefined : key,
      );
    }
    case "remove-parked-fence":
      return unlink(observed.fenceStage!, "retirement-fence", fault);
    case "finish-v2-cleanup":
    case "finish-legacy-cleanup":
      finishOperation(state, observed, fault);
      publishJournal(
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

export async function runSecretStoreTransition(
  input: MigrationPaths & {
    readonly command: Transition | "recover" | "startup-cleanup";
    readonly lease: { readonly mode: "exclusive" | "shared"; assertHeld(stateDir: string): void };
    readonly previousBuild?: string;
    readonly fault?: StoreBoundary;
  },
) {
  if (input.lease.mode !== "exclusive") throw new SecretStoreTransitionError("layout_recovery");
  input.lease.assertHeld(input.stateDir);
  using home = withHome(input);
  const fault: StoreBoundary = (boundary) => {
    input.signal?.throwIfAborted();
    input.fault?.(boundary);
  };
  const direction =
    input.command === "upgrade" || input.command === "downgrade" ? input.command : undefined;
  let entered = false;
  for (;;) {
    using scope = new DisposableStack();
    input.lease.assertHeld(input.stateDir);
    let observed: Observed;
    try {
      observed = await observe(home, scope);
    } catch (cause) {
      throw new SecretStoreTransitionError(diskReason(cause));
    }
    const { phase, action, keyId } = observed;
    if (typeof action !== "string") throw new SecretStoreTransitionError(action.refuse);
    if (
      input.command === "startup-cleanup" &&
      !["absent", "legacy_cleanup", "v2_cleanup", "v2", "legacy"].includes(phase)
    ) {
      throw new SecretStoreTransitionError("layout_recovery");
    }
    if (action === "legacy" || action === "v2") {
      if (direction === undefined || entered) return { phase, action, keyId };
      if (direction === "upgrade" ? action !== "legacy" : action !== "v2") {
        throw new SecretStoreTransitionError(
          direction === "upgrade" ? "already_sealed" : "already_legacy",
        );
      }
      await beginTransition(home, observed, direction, input.previousBuild, fault);
      entered = true;
    } else {
      if (direction !== undefined && !entered)
        throw new SecretStoreTransitionError("layout_recovery");
      await execute(home, observed, fault);
    }
  }
}

const withMaintenanceTask = Effect.fn("SecretStoreMigration.withMaintenanceTask")(function* <A>(
  run: (signal: AbortSignal) => Promise<A>,
) {
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      const abort = new AbortController();
      const result = run(abort.signal).then(
        (value) => ({ value }) as const,
        (cause: unknown) =>
          ({ failure: new SecretStoreTransitionError(diskReason(cause)) }) as const,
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
)(function* (
  input: Parameters<typeof runSecretStoreTransition>[0] & {
    readonly lease: SecretStoreAdmission.SecretStoreLayoutLeaseWitness;
  },
) {
  const classification = classifySecretStoreLayout(input.stateDir);
  if (
    input.command !== "upgrade" &&
    classification.status === "v2" &&
    classification.recordTemp === "owned" &&
    classification.keyId !== undefined
  ) {
    yield* sweepAdmittedRecordTemps(input.lease, classification.keyId).pipe(
      Effect.mapError(
        (cause) =>
          new SecretStoreTransitionError(
            diskReason(cause instanceof SecretStoreLockError ? cause : cause.cause),
          ),
      ),
    );
  }
  return yield* withMaintenanceTask((signal) => runSecretStoreTransition({ ...input, signal }));
});

export const finishOwnedSecretStoreCleanup = Effect.fn("SecretStoreMigration.finishOwnedCleanup")(
  function* (paths: MigrationPaths) {
    const { status } = classifySecretStoreLayout(paths.stateDir);
    if (status !== "legacy_cleanup" && status !== "v2_cleanup") return;
    const platform = yield* HostProcess.Platform;
    const lease = yield* SecretStoreAdmission.acquireLayoutAdmission({
      ...paths,
      mode: "exclusive",
      busyTimeoutMs: 0,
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
  const layout = classifySecretStoreLayout(paths.stateDir);
  if (layout.status !== "v2" || layout.keyId === undefined) return;
  yield* sweepAdmittedRecordTemps(lease, layout.keyId).pipe(
    Effect.mapError(
      (cause) =>
        new SecretStoreAdmission.SecretStoreAdmissionError({
          baseDir: paths.baseDir,
          stateDir: paths.stateDir,
          reason:
            cause instanceof SecretStoreLockError
              ? cause.reason
              : startupReason(diskReason(cause.cause)),
        }),
    ),
  );
  const platform = yield* HostProcess.Platform;
  const status = yield* withMaintenanceTask(async (signal) => {
    lease.assertHeld(paths.stateDir);
    return statusSecretStore({ ...paths, platform, signal });
  }).pipe(
    Effect.mapError(
      () =>
        new SecretStoreAdmission.SecretStoreAdmissionError({
          baseDir: paths.baseDir,
          stateDir: paths.stateDir,
          reason: "unsafe_lock",
        }),
    ),
  );
  if (status.action === "v2") return;
  const reason = typeof status.action === "object" ? status.action.refuse : "layout_recovery";
  return yield* new SecretStoreAdmission.SecretStoreAdmissionError({
    baseDir: paths.baseDir,
    stateDir: paths.stateDir,
    reason: startupReason(reason),
  });
});

function startupReason(reason: MigrationReason): SecretStoreAdmission.SecretStoreAdmissionReason {
  return reason === "already_sealed" || reason === "already_legacy" ? "layout_recovery" : reason;
}
