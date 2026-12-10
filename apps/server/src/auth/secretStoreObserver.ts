// @effect-diagnostics nodeBuiltinImport:off - The observer binds directly to native filesystem descriptors.
import * as NodeCrypto from "node:crypto";

import { isSkillTreeNativeError } from "../skills/skillTreeNative.ts";
import { observeLocalKey, type LocalKey } from "./LocalKeyStore.ts";
import {
  authenticateRecord,
  fingerprintClearRecord,
  isRecordBasename,
  manifestDigest,
  isSecretStoreFormatError,
  type RecordFingerprint,
} from "./SecretStoreFormat.ts";
import {
  isSecretStoreDiskError,
  openSecretStoreForObservation,
  sameIdentity,
  type SecretStoreFileIdentity,
  type StoreDirectory,
  type StoreFile,
} from "./secretStoreFiles.ts";
import {
  decodeSecretStoreJournal,
  LEGACY_SECRETS_DIRNAME,
  MAX_LAYOUT_MARKER_BYTES,
  recoveryPhase,
  RESTORE_JOURNAL_FILENAME,
  RESTORE_JOURNAL_NEXT_FILENAME,
  SECRET_STORE_FENCE,
  SECRET_STORE_LAYOUT_FILENAME,
  SECRET_STORE_LAYOUT_NEXT_FILENAME,
  SECRET_STORE_PLAN_TRANSITION_DIR,
  SECRET_STORE_TRANSITION_DIR,
  V2_SECRETS_DIRNAME,
  type PrepareSecretStoreJournal,
  type RetirementProof,
  type SecretStoreJournal,
} from "./secretStoreJournal.ts";
import {
  directoryBinding,
  directoryMeaning,
  EMPTY_RETIREMENT,
  fenceMeaning,
  FENCE_STAGE,
  markerTempMeaning,
  operationIdOf,
  retirementState,
  transitionNamespace,
  V1_NEXT,
  V1_PREVIOUS,
  V2_NEXT,
  V2_PREVIOUS,
} from "./secretStoreEntries.ts";
import { openSealedRecordTemp, openSealedStoreRecord } from "./secretStoreRecords.ts";
import type { LayoutLockLease } from "./SecretStoreLock.ts";
import type { SecretStoreLayoutClassification } from "./secretStoreLayout.ts";
import {
  decideSecretStoreRecovery,
  localKeyRefusal,
  type ObservedEntry,
  type RecoveryAction,
  type RecoveryDisk,
  type RecoveryPhase,
  type RecoveryRefusal,
} from "./secretStoreRecovery.ts";

export const FENCE_BYTES = Buffer.from(SECRET_STORE_FENCE);

export type MigrationPaths = {
  readonly baseDir: string;
  readonly stateDir: string;
  readonly platform?: NodeJS.Platform;
  readonly architecture?: NodeJS.Architecture;
  readonly signal?: AbortSignal;
};
export type MigrationReason =
  | RecoveryRefusal
  | "unsafe_home"
  | "unsupported_filesystem"
  | "legacy_store_uninitialized"
  | "already_sealed"
  | "already_legacy"
  | "layout_recovery"
  | "disk_io"
  | "disk_full";

export const conversionOnlyReason = (reason: MigrationReason) =>
  reason === "already_sealed" ||
  reason === "already_legacy" ||
  reason === "legacy_store_uninitialized";

// @effect-diagnostics-next-line extendsNativeError:off -- The raw filesystem protocol also runs without an Effect runtime.
export class SecretStoreTransitionError extends Error {
  readonly _tag = "SecretStoreTransitionError";

  readonly reason: MigrationReason;

  readonly detail: string | undefined;
  readonly outcome:
    | "before"
    | "moved"
    | "swapped"
    | "indeterminate"
    | "interrupted"
    | "aborted"
    | undefined;

  constructor(
    reason: MigrationReason,
    detail?: string,
    outcome?: SecretStoreTransitionError["outcome"],
  ) {
    super(`Secret-store maintenance refused (${reason}).`);
    this.reason = reason;
    this.detail = detail;
    this.outcome = outcome;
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
    if (cause.code === "EACCES" || cause.code === "EPERM" || cause.code === "EROFS")
      return "unreadable_image";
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

export function homeFailureReason(cause: unknown): MigrationReason {
  const reason = diskReason(cause);
  if (
    reason === "unexpected_artifact" ||
    (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOTDIR")
  ) {
    return "unsafe_home";
  }
  return reason;
}

export function openObservedHome(paths: MigrationPaths) {
  try {
    return openSecretStoreForObservation(
      paths.baseDir,
      paths.stateDir,
      paths.platform,
      paths.architecture,
      false,
      paths.signal,
    );
  } catch (cause) {
    if (isSkillTreeNativeError(cause) && cause.call === "load") throw cause;
    throw new SecretStoreTransitionError(homeFailureReason(cause));
  }
}

export function readJournal(parent: StoreDirectory, name: string, scope: DisposableStack) {
  const stat = parent.statAt(name);
  if (stat === null) return undefined;
  parent.requireExactName(name);
  const file = scope.use(parent.file(name, stat));
  const bytes = file.readBounded(MAX_LAYOUT_MARKER_BYTES);
  return { file, bytes, journal: decodeSecretStoreJournal(bytes) };
}

function isInvalidEntry(cause: unknown) {
  return (
    isSecretStoreDiskError(cause) &&
    (cause.reason === "unsafe_image" || cause.reason === "unexpected_artifact")
  );
}

function observeStoreEntry<A>(read: () => A) {
  try {
    return { entry: read(), invalid: false };
  } catch (cause) {
    if (isInvalidEntry(cause)) return { entry: undefined, invalid: true };
    throw cause;
  }
}

export type RecordProof = RecordFingerprint & {
  readonly identity: SecretStoreFileIdentity;
  readonly modified: bigint;
  readonly changed: bigint;
  readonly mode: bigint;
};

export function recordFile(directory: StoreDirectory, name: string, sealed: boolean) {
  const stat = directory.statAt(name);
  if (!isRecordBasename(name) || stat === null)
    throw new SecretStoreTransitionError("unexpected_artifact");
  return sealed
    ? openSealedStoreRecord(directory, name, stat)
    : directory.file(name, stat, "trusted");
}

export async function scanRecords(
  directory: StoreDirectory,
  key?: LocalKey,
  names = directory.names(),
  verifyFile?: (file: StoreFile) => void,
): Promise<ReadonlyArray<RecordProof>> {
  const records = [];
  for (const name of names.toSorted()) {
    using file = recordFile(directory, name, key !== undefined);
    const fingerprint =
      key === undefined
        ? await fingerprintClearRecord(name, file.source())
        : await authenticateRecord(key, name, file.source());
    verifyFile?.(file);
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

export function sameTimes(left: ReadonlyArray<RecordProof>, right: ReadonlyArray<RecordProof>) {
  return (
    left.length === right.length &&
    left.every(
      (record, index) =>
        record.basename === right[index]?.basename && record.modified === right[index].modified,
    )
  );
}

const absentEntry = { kind: "absent" } as const;
const otherEntry = { kind: "other", identity: "verified" } as const;

function observeDirectory(
  parent: StoreDirectory | undefined,
  name: string,
  scope: DisposableStack,
  trusted = false,
) {
  if (parent === undefined) return { entry: absentEntry };
  const policy = trusted ? "trusted" : "private";
  const observed = observeStoreEntry(() => scope.use(parent.directory(name, policy)));
  if (observed.invalid) return { entry: otherEntry };
  const directory = observed.entry;
  if (directory === undefined) return { entry: absentEntry };
  return {
    directory,
    entry: directoryMeaning(
      { kind: "directory", exactName: true, stat: directory.stat },
      parent.stat.uid,
      policy,
    ),
  };
}

function observeFence(
  parent: StoreDirectory,
  name: string,
  scope: DisposableStack,
  allowPrefix: boolean,
  liveFence = false,
) {
  const stat = parent.statAt(name);
  if (stat === null || stat.kind === "directory") return undefined;
  const observed = observeStoreEntry(() => {
    parent.requireExactName(name);
    const file = scope.use(parent.file(name, stat, liveFence ? "live-fence" : "private"));
    const bytes =
      file.stat.size <= BigInt(FENCE_BYTES.length) ? file.readBounded(FENCE_BYTES.length) : null;
    return {
      file,
      entry: fenceMeaning(
        { kind: "file", exactName: true, stat: file.stat },
        bytes,
        parent.stat.uid,
        FENCE_BYTES,
        allowPrefix,
        liveFence,
      ),
    };
  });
  return observed.entry ?? { file: undefined, entry: otherEntry };
}

function bindImage(image: Image, expected: SecretStoreFileIdentity | undefined): Image {
  return image.directory === undefined
    ? image
    : { ...image, entry: verifyIdentity(image.entry, image.directory.identity, expected) };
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

function imageEntryFailure(cause: unknown, entry: ObservedEntry): ObservedEntry {
  if (isSecretStoreFormatError(cause)) return { ...entry, digest: "corrupt" };
  if (
    isInvalidEntry(cause) ||
    (cause instanceof SecretStoreTransitionError && cause.reason === "unexpected_artifact")
  )
    return otherEntry;
  throw cause;
}

async function verifyImage(
  image: Image,
  digest: string,
  key?: LocalKey,
  retirement?: RetirementProof,
) {
  const { entry, directory } = image;
  if (directory === undefined || entry.identity === "changed") return { entry, records: undefined };
  try {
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
    const records = await scanRecords(image.directory, key);
    return {
      entry: {
        ...entry,
        digest: manifestDigest(records) === digest ? "verified" : "mismatch",
      } satisfies ObservedEntry,
      records,
    };
  } catch (cause) {
    return { entry: imageEntryFailure(cause, entry), records: undefined };
  }
}

function sha256(value: string) {
  return `sha256:${NodeCrypto.createHash("sha256").update(value).digest("hex")}`;
}

export function retirementDigests(records: ReadonlyArray<RecordProof>) {
  const digests = [EMPTY_RETIREMENT];
  let suffix = EMPTY_RETIREMENT;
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

export function formRetirement(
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

async function markerProof<A>(gather: () => Promise<A>): Promise<A | null> {
  try {
    return await gather();
  } catch (cause) {
    if (
      isSecretStoreFormatError(cause) ||
      isInvalidEntry(cause) ||
      (cause instanceof SecretStoreTransitionError && cause.reason === "unexpected_artifact")
    )
      return null;
    throw cause;
  }
}

function observeSealedRecords(directory: StoreDirectory, keyId: string, allowScratch: boolean) {
  const names: string[] = [];
  let recordTemp: RecoveryDisk["recordTemp"];
  for (const name of directory.names()) {
    try {
      if (isRecordBasename(name)) {
        const stat = directory.statAt(name);
        if (stat === null) continue;
        using _file = openSealedStoreRecord(directory, name, stat);
        names.push(name);
      } else {
        if (!allowScratch) return { names, recordTemp: "foreign" as const };
        using file = openSealedRecordTemp(directory, name, keyId);
        if (file !== undefined) recordTemp = "owned";
      }
    } catch (cause) {
      if (
        ((isSkillTreeNativeError(cause) && cause.reason === "missing") ||
          (isSecretStoreDiskError(cause) && cause.reason === "identity_mismatch") ||
          isInvalidEntry(cause)) &&
        directory.statAt(name) === null
      )
        continue;
      if (isInvalidEntry(cause)) return { names, recordTemp: "foreign" as const };
      throw cause;
    }
  }
  return { names, recordTemp };
}

export type Observed = {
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
  readonly clearStage?: StoreDirectory | undefined;
  readonly legacy?: StoreDirectory | undefined;
  readonly sealed?: StoreDirectory | undefined;
  readonly v1Next?: StoreDirectory | undefined;
  readonly v2Next?: StoreDirectory | undefined;
  readonly v1Previous?: StoreDirectory | undefined;
  readonly v2Previous?: StoreDirectory | undefined;
};

type ObservationHome = ReturnType<typeof openSecretStoreForObservation>;

export function observe(home: ObservationHome, scope: DisposableStack, depth: "layout"): Observed;
export function observe(
  home: ObservationHome,
  scope: DisposableStack,
): Observed | Promise<Observed>;
export function observe(home: ObservationHome, scope: DisposableStack, depth?: "layout") {
  const state = home?.state;
  if (state === undefined) {
    const key = home === undefined ? undefined : scope.use(observeLocalKey(home));
    const action = decideSecretStoreRecovery(
      "absent",
      key?.temp === undefined ? {} : { keyTemp: key.temp },
    );
    return { phase: "absent", action, key } satisfies Observed;
  }
  if (
    [RESTORE_JOURNAL_FILENAME, RESTORE_JOURNAL_NEXT_FILENAME].some(
      (name) => state.statAt(name) !== null,
    )
  ) {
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
  const key = scope.use(observeLocalKey(home!, keyId, keyFile));
  const operationId = operationIdOf(journal);
  const transitionRoot = observeDirectory(state, SECRET_STORE_PLAN_TRANSITION_DIR, scope);
  const root = transitionRoot.directory;
  const observedOperation = observeDirectory(
    operationId === undefined ? undefined : root,
    operationId ?? "",
    scope,
  );
  const operation = observedOperation.directory;
  const operationNames = operation?.names() ?? [];
  const operationProof = directoryBinding(
    operation?.identity,
    journal !== undefined && "operationDir" in journal ? journal.operationDir : undefined,
    operationNames.length !== 0,
  );
  const namespace = transitionNamespace({
    obsolete: state.statAt(SECRET_STORE_TRANSITION_DIR) !== null,
    root: transitionRoot.entry,
    operationId,
    operation: observedOperation.entry,
    rootNames: root?.names() ?? [],
    operationNames,
  });
  const fence = observeFence(state, LEGACY_SECRETS_DIRNAME, scope, false, true);
  const legacy = observeDirectory(state, LEGACY_SECRETS_DIRNAME, scope, true);
  const sealed = observeDirectory(state, V2_SECRETS_DIRNAME, scope);
  const v2Next = observeDirectory(operation, V2_NEXT, scope);
  const v1Next = observeDirectory(operation, V1_NEXT, scope);
  const v1Previous = observeDirectory(operation, V1_PREVIOUS, scope, true);
  const v2Previous = observeDirectory(operation, V2_PREVIOUS, scope);
  const boundPrepare =
    journal?.phase === "upgrade_prepare" &&
    !!journal.operationDir &&
    !!journal.candidateDir &&
    !journal.retirement;
  const parkedFence =
    (phase === "downgrade_commit" || phase === "legacy_cleanup") &&
    !!journal &&
    "fenceFile" in journal;
  const fenceStage =
    operation && observeFence(operation, FENCE_STAGE, scope, boundPrepare, parkedFence);
  const clearStage =
    (phase === "upgrade_commit" || phase === "downgrade_commit") &&
    fence?.entry.kind === "fence" &&
    sealed.directory &&
    operationNames.length === 1 &&
    operationNames[0] === FENCE_STAGE &&
    !fenceStage
      ? observeDirectory(operation, FENCE_STAGE, scope, phase === "upgrade_commit")
      : undefined;
  const retirement =
    journal !== undefined && "retirement" in journal ? journal.retirement : undefined;
  const retirementKind = retirementState(journal);
  const records =
    depth !== "layout" && keyId !== undefined && sealed.directory !== undefined
      ? observeSealedRecords(sealed.directory, keyId, phase === "v2")
      : undefined;

  const published = journal !== undefined && "sourceDir" in journal ? journal : undefined;
  const upgrade = phase === "upgrade_commit" || phase === "v2_cleanup";
  const clearIdentity = upgrade ? published?.sourceDir : published?.candidateDir;
  const sealedIdentity = upgrade ? published?.candidateDir : published?.sourceDir;
  const images = {
    legacy: bindImage(clearStage ?? legacy, clearIdentity),
    sealed: bindImage(sealed, sealedIdentity),
    v1Previous: bindImage(v1Previous, clearIdentity),
    v2Previous: bindImage(v2Previous, sealedIdentity),
    v1Next: bindImage(v1Next, clearIdentity),
    v2Next: bindImage(v2Next, sealedIdentity),
  };
  const legacyFence =
    fence?.file === undefined
      ? fence?.entry
      : verifyIdentity(fence.entry, fence.file.identity, published?.fenceFile);
  const stagedFence =
    fenceStage?.file === undefined
      ? fenceStage?.entry
      : verifyIdentity(fenceStage.entry, fenceStage.file.identity, published?.fenceFile);
  const prepare =
    journal !== undefined && "operationId" in journal && published === undefined
      ? (journal as PrepareSecretStoreJournal)
      : undefined;
  const candidateName = phase === "upgrade_prepare" ? "v2Next" : "v1Next";
  const candidate = images[candidateName];
  const candidateProof =
    prepare !== undefined && candidate.directory !== undefined
      ? directoryBinding(
          candidate.directory.identity,
          prepare.candidateDir,
          prepare.candidateDir === undefined && candidate.directory.names().length !== 0,
        )
      : undefined;
  const layout: RecoveryDisk = {
    ...(depth === "layout" ? { depth } : {}),
    legacy: legacyFence ?? images.legacy.entry,
    sealed: images.sealed.entry,
    v2Next: images.v2Next.entry,
    v1Next: images.v1Next.entry,
    v1Previous: images.v1Previous.entry,
    v2Previous: images.v2Previous.entry,
    operation: operation !== undefined,
    key: key.entry,
    ...(namespace === undefined ? {} : { namespace }),
    ...(operationProof === undefined ? {} : { operationProof }),
    ...(candidateProof === undefined ? {} : { candidateProof }),
    ...(retirementKind === undefined ? {} : { retirement: retirementKind }),
    ...(nextInvalid ? { markerTemp: "foreign" as const } : {}),
    ...(key.temp === undefined ? {} : { keyTemp: key.temp }),
    ...(records?.recordTemp === undefined ? {} : { recordTemp: records.recordTemp }),
    fenceStage: clearStage
      ? images.legacy.entry
      : phase === "upgrade_prepare" && fenceStage && !boundPrepare
        ? otherEntry
        : (stagedFence ?? (operationNames.includes(FENCE_STAGE) ? otherEntry : absentEntry)),
  };
  const finish = (action: RecoveryAction): Observed => ({
    phase,
    action,
    key,
    keyId: keyId ?? key.key?.id,
    recordTemp: layout.recordTemp === "owned" ? "owned" : undefined,
    journal,
    marker: marker?.file,
    next: next?.file,
    root,
    operation,
    fence: fence?.file,
    fenceStage: fenceStage?.file,
    clearStage: clearStage?.directory,
    legacy: legacy.directory,
    sealed: sealed.directory,
    v1Next: v1Next.directory,
    v2Next: v2Next.directory,
    v1Previous: v1Previous.directory,
    v2Previous: v2Previous.directory,
  });
  const markerState = (action: RecoveryAction) => {
    const retiree =
      action === "retire-v1"
        ? v1Previous.directory
        : action === "retire-v2"
          ? v2Previous.directory
          : action === "abort-upgrade"
            ? v2Next.directory
            : v1Next.directory;
    return {
      retiree,
      facts: {
        action,
        journal,
        keyId: key.key?.id,
        keyFile: key.key?.identity,
        operation: operation?.identity,
        rootPresent: root !== undefined,
        legacy: legacy.directory?.identity,
        sealed: sealed.directory?.identity,
        v1Next: v1Next.directory?.identity,
        v2Next: v2Next.directory?.identity,
        fence: fence?.file?.identity,
        fenceStage: fenceStage?.file?.identity,
        completeStage: stagedFence?.kind === "fence",
        retiree: retiree?.identity,
        retireeHasRecords: retiree !== undefined && retiree.names().length !== 0,
      },
    };
  };
  if (depth === "layout") {
    const action = decideSecretStoreRecovery(phase, layout);
    if (next === undefined || typeof action !== "string") return finish(action);
    const { kind } = markerTempMeaning(next.bytes, markerState(action).facts);
    return finish(decideSecretStoreRecovery(phase, { ...layout, markerTemp: kind }));
  }

  return (async () => {
    let disk = layout;
    if (published !== undefined && key.key !== undefined && key.entry.identity === "verified") {
      const digest =
        "cleanupOperationId" in published
          ? published.cleanupManifestDigest
          : published.manifestDigest;
      const checkedLegacy = await verifyImage(images.legacy, digest);
      const checkedSealed = await verifyImage(images.sealed, digest, key.key);
      const checkedV1Previous = await verifyImage(images.v1Previous, digest, undefined, retirement);
      const checkedV2Previous = await verifyImage(images.v2Previous, digest, key.key, retirement);
      const checkedV1Next = await verifyImage(images.v1Next, digest);
      const checkedV2Next = await verifyImage(images.v2Next, digest, key.key);
      const clear = checkedLegacy.records ?? checkedV1Previous.records ?? checkedV1Next.records;
      const encrypted = checkedSealed.records ?? checkedV2Previous.records ?? checkedV2Next.records;
      disk = {
        ...disk,
        legacy: legacyFence ?? checkedLegacy.entry,
        sealed: checkedSealed.entry,
        v1Previous: checkedV1Previous.entry,
        v2Previous: checkedV2Previous.entry,
        v1Next: checkedV1Next.entry,
        v2Next: checkedV2Next.entry,
        ...(clearStage ? { fenceStage: checkedLegacy.entry } : {}),
        ...(clear !== undefined &&
        encrypted !== undefined &&
        !sameTimes(clear, encrypted) &&
        manifestDigest(clear) === digest &&
        manifestDigest(encrypted) === digest
          ? { times: "mismatch" }
          : {}),
      };
    } else if (
      prepare?.candidateDir !== undefined &&
      candidate.directory !== undefined &&
      candidateProof === undefined
    ) {
      if (retirement !== undefined) {
        const checked = await verifyImage(candidate, retirement.digest, undefined, retirement);
        disk = { ...disk, [candidateName]: checked.entry };
      } else {
        try {
          for (const name of candidate.directory.names()) {
            using _file = recordFile(candidate.directory, name, false);
          }
        } catch (cause) {
          if (diskReason(cause) !== "unexpected_artifact") throw cause;
          disk = { ...disk, namespace: "unexpected_members" };
        }
      }
    }
    let action = decideSecretStoreRecovery(phase, disk);
    if (
      (action === "v2" || action === "abort-downgrade") &&
      key.key !== undefined &&
      sealed.directory !== undefined
    ) {
      try {
        await scanRecords(sealed.directory, key.key, records?.names);
      } catch (cause) {
        const entry = imageEntryFailure(cause, sealed.entry);
        disk = { ...disk, sealed: entry };
        action = decideSecretStoreRecovery(phase, disk);
      }
    }
    if (next !== undefined && typeof action === "string") {
      const { retiree, facts } = markerState(action);
      let meaning = markerTempMeaning(next.bytes, facts);
      const provedRetirement =
        meaning.kind === "unread" && meaning.proofs.includes("retirement") && retiree !== undefined
          ? await markerProof(async () =>
              formRetirement(retiree, retirementDigests(await scanRecords(retiree)), 0),
            )
          : null;
      meaning = markerTempMeaning(next.bytes, { ...facts, retirement: provedRetirement });
      if (meaning.kind === "unread") {
        const upgrading = action === "abort-upgrade";
        const source = upgrading ? legacy.directory : sealed.directory;
        const candidate = upgrading ? v2Next.directory : v1Next.directory;
        const manifest =
          source !== undefined && candidate !== undefined && key.key !== undefined
            ? await markerProof(async () => {
                const original = await scanRecords(source, upgrading ? undefined : key.key);
                const copy = await scanRecords(candidate, upgrading ? key.key : undefined);
                const digest = manifestDigest(original);
                return digest === manifestDigest(copy) && sameTimes(original, copy) ? digest : null;
              })
            : null;
        meaning = markerTempMeaning(next.bytes, {
          ...facts,
          retirement: provedRetirement,
          manifest,
        });
      }
      action = decideSecretStoreRecovery(phase, { ...disk, markerTemp: meaning.kind });
    }
    return finish(action);
  })();
}

export function observeSecretStoreLayout(paths: MigrationPaths): SecretStoreLayoutClassification {
  try {
    using home = openObservedHome(paths);
    using scope = new DisposableStack();
    const { action, phase, keyId } = observe(home, scope, "layout");
    if (typeof action === "object") {
      return action.refuse === "restore_journal"
        ? { status: "restore_journal" }
        : { status: "unsafe_layout", reason: action.refuse };
    }
    if (action === "legacy") return { status: "legacy" };
    if (action === "v2")
      return {
        status: "v2",
        ...(keyId === undefined ? {} : { keyId }),
      };
    if (phase === "v2" || phase === "v2_cleanup") return { status: "v2_cleanup" };
    if (phase === "absent" || phase === "legacy" || phase === "legacy_cleanup")
      return { status: "legacy_cleanup" };
    return { status: "layout_recovery" };
  } catch (cause) {
    if (isSkillTreeNativeError(cause) && cause.call === "load")
      return { status: "unsupported_layout" };
    const reason = diskReason(cause);
    if (conversionOnlyReason(reason) || reason === "layout_recovery")
      return { status: "unsafe_layout" };
    return { status: "unsafe_layout", reason };
  }
}

export async function observeSecretStoreStatus(
  paths: MigrationPaths,
  lease: Pick<LayoutLockLease, "assertHeld"> | undefined,
) {
  try {
    using home = openObservedHome(paths);
    using scope = new DisposableStack();
    lease?.assertHeld(paths.stateDir);
    const observed =
      lease === undefined ? observe(home, scope, "layout") : await observe(home, scope);
    const { phase, action, key, keyId, journal, recordTemp } = observed;
    const recordsUnchecked =
      lease === undefined &&
      [observed.sealed, observed.v2Next, observed.v2Previous].some((image) => image !== undefined);
    const previousBuild =
      journal !== undefined && "previousBuild" in journal ? journal.previousBuild : undefined;
    return {
      phase,
      action,
      keyId,
      previousBuild,
      upgradeRefusal: action === "legacy" ? localKeyRefusal(key?.entry, false) : undefined,
      ...(recordTemp === undefined ? {} : { recordTemp }),
      ...(recordsUnchecked ? { recordsUnchecked: true } : {}),
    };
  } catch (cause) {
    return {
      phase: "unavailable",
      action: { refuse: diskReason(cause) },
      upgradeRefusal: undefined,
    } as const;
  }
}
