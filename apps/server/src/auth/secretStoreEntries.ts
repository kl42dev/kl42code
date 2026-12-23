// @effect-diagnostics nodeBuiltinImport:off - A fixed hash is the empty retirement cursor.
import * as NodeCrypto from "node:crypto";
import type { SecretStoreFileIdentity } from "./secretStoreFiles.ts";
import type {
  CommitSecretStoreJournal,
  PrepareSecretStoreJournal,
  RetirementProof,
  SecretStoreJournal,
} from "./secretStoreLayout.ts";
import type { ObservedEntry, RecoveryAction, RecoveryDisk } from "./secretStoreRecovery.ts";
import {
  keyIdFromFrame,
  matchesFirstPrepareWrite,
  matchesKeyWrite,
  matchesRecordWrite,
  matchesStoreWrite,
  RECORD_TEMP_NAME,
  serializeStoreJournal,
} from "./secretStoreTemp.ts";

export type EntryStat = {
  readonly uid: bigint;
  readonly mode: bigint;
  readonly nlink: bigint;
  readonly size: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
};

type PresentEntry = {
  readonly kind: "directory" | "file" | "other";
  readonly exactName: boolean;
  readonly stat: EntryStat;
};

export type EntryFacts =
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable" }
  | PresentEntry;

const otherEntry = { kind: "other", identity: "verified" } as const;
const directoryEntry = { kind: "directory", identity: "verified" } as const;

export function directoryModeMatches(mode: bigint, policy: "trusted" | "private" | "home") {
  return policy === "private"
    ? (mode & 0o7777n) === 0o700n
    : policy === "home" || (mode & 0o022n) === 0n;
}

export function directoryMeaning(
  facts: EntryFacts,
  uid: bigint | undefined,
  policy: "trusted" | "private",
): ObservedEntry {
  if (facts.kind === "absent" || facts.kind === "unreadable") return { kind: facts.kind };
  return facts.kind === "directory" &&
    facts.exactName &&
    (facts.stat.uid === uid || (uid === undefined && policy === "trusted")) &&
    directoryModeMatches(facts.stat.mode, policy)
    ? directoryEntry
    : otherEntry;
}

export function isPrivateFile(
  facts: EntryFacts,
  uid: bigint | undefined,
  links = 1n,
  liveFence = false,
): facts is PresentEntry & { kind: "file" } {
  return (
    facts.kind === "file" &&
    facts.exactName &&
    facts.stat.uid === uid &&
    ((facts.stat.mode & 0o7777n) === 0o600n ||
      (liveFence && (facts.stat.mode & 0o7777n) === 0o700n)) &&
    facts.stat.nlink === links
  );
}

export function fenceMeaning(
  facts: EntryFacts,
  bytes: Buffer | null,
  uid: bigint | undefined,
  writer: Buffer,
  allowPrefix: boolean,
  liveFence = false,
): ObservedEntry {
  if (facts.kind === "absent" || facts.kind === "unreadable") return { kind: facts.kind };
  if (
    !isPrivateFile(facts, uid, 1n, liveFence) ||
    bytes === null ||
    !matchesStoreWrite(bytes, writer)
  )
    return otherEntry;
  if (bytes.length === writer.length)
    return { kind: "fence", identity: "verified", digest: "verified" };
  return allowPrefix ? { kind: "file", identity: "verified" } : otherEntry;
}

export function recordTempMeaning(
  name: string,
  facts: EntryFacts,
  bytes: Buffer | null,
  uid: bigint,
  keyId: string,
): RecoveryDisk["recordTemp"] {
  if (facts.kind === "absent") return undefined;
  if (facts.kind === "unreadable") return "unreadable";
  return RECORD_TEMP_NAME.test(name) &&
    isPrivateFile(facts, uid) &&
    bytes !== null &&
    matchesRecordWrite(bytes, facts.stat.size, keyId)
    ? "owned"
    : "foreign";
}

export function hostKeyMeaning(input: {
  readonly live: EntryFacts;
  readonly liveBytes: Buffer | null;
  readonly next: EntryFacts;
  readonly nextBytes: Buffer | null;
  readonly uid: bigint | undefined;
  readonly expectedId: string | undefined;
  readonly expectedFile: SecretStoreFileIdentity | undefined;
}) {
  const { live, liveBytes, next, nextBytes, uid, expectedId, expectedFile } = input;
  const linked =
    isPrivateFile(live, uid, 2n) &&
    isPrivateFile(next, uid, 2n) &&
    live.stat.dev === next.stat.dev &&
    live.stat.ino === next.stat.ino;
  const id =
    (isPrivateFile(live, uid) || linked) && liveBytes !== null
      ? keyIdFromFrame(liveBytes)
      : undefined;
  let entry: ObservedEntry = { kind: live.kind === "absent" ? "absent" : "unreadable" };
  if (id !== undefined && live.kind === "file") {
    const matches =
      (expectedId === undefined || expectedId === id) &&
      (expectedFile === undefined ||
        (expectedFile.device === live.stat.dev.toString() &&
          expectedFile.inode === live.stat.ino.toString()));
    entry = { kind: "file", digest: "verified", identity: matches ? "verified" : "changed" };
  }
  const temp: RecoveryDisk["keyTemp"] =
    next.kind === "absent"
      ? undefined
      : nextBytes !== null &&
          ((linked && id !== undefined && keyIdFromFrame(nextBytes) === id) ||
            (live.kind === "absent" && isPrivateFile(next, uid) && matchesKeyWrite(nextBytes)))
        ? "owned"
        : "foreign";
  return { entry, id, temp };
}

export const V2_NEXT = "v2.next";
export const V1_NEXT = "v1.next";
export const V1_PREVIOUS = "v1.previous";
export const V2_PREVIOUS = "v2.previous";
export const FENCE_STAGE = "v2.fence";
const operationMembers: ReadonlyArray<string> = [
  V1_NEXT,
  V2_NEXT,
  V1_PREVIOUS,
  V2_PREVIOUS,
  FENCE_STAGE,
];

export function operationIdOf(journal: SecretStoreJournal | undefined) {
  if (journal === undefined) return undefined;
  if ("operationId" in journal) return journal.operationId;
  if ("cleanupOperationId" in journal) return journal.cleanupOperationId;
  return undefined;
}

export function directoryBinding(
  observed: SecretStoreFileIdentity | undefined,
  expected: SecretStoreFileIdentity | undefined,
  hasMembers: boolean,
): RecoveryDisk["operationProof"] {
  if (observed === undefined) return undefined;
  if (expected === undefined) return hasMembers ? "unbound_nonempty" : undefined;
  if (observed.device !== expected.device || observed.inode !== expected.inode) return "changed";
  return undefined;
}

export const EMPTY_RETIREMENT = `sha256:${NodeCrypto.hash("sha256", "t3/server-secret-store/retirement/v1\0")}`;

export function retirementState(
  journal: SecretStoreJournal | undefined,
): RecoveryDisk["retirement"] {
  const retirement =
    journal !== undefined && "retirement" in journal ? journal.retirement : undefined;
  if (retirement === undefined) return undefined;
  return retirement.digest === EMPTY_RETIREMENT || retirement.nextDigest === EMPTY_RETIREMENT
    ? "complete"
    : "pending";
}

export function transitionNamespace(input: {
  readonly obsolete: boolean;
  readonly root: ObservedEntry;
  readonly rootNames: ReadonlyArray<string>;
  readonly operationId: string | undefined;
  readonly operation: ObservedEntry;
  readonly operationNames: ReadonlyArray<string>;
}): RecoveryDisk["namespace"] {
  if (input.obsolete) return "obsolete";
  if (input.root.kind === "absent") return undefined;
  if (
    input.root.kind !== "directory" ||
    (input.operation.kind !== "absent" && input.operation.kind !== "directory")
  )
    return "unsafe";
  if (input.operationId === undefined) return "stray";
  if (
    input.rootNames.some((name) => name !== input.operationId) ||
    input.operationNames.some((name) => !operationMembers.includes(name))
  )
    return "unexpected_members";
  return undefined;
}

export function formCommit(
  prepare: PrepareSecretStoreJournal,
  source: SecretStoreFileIdentity,
  candidate: SecretStoreFileIdentity,
  operation: SecretStoreFileIdentity,
  key: SecretStoreFileIdentity,
  manifest: string,
  fence: SecretStoreFileIdentity | undefined,
): CommitSecretStoreJournal {
  const { retirement: _retirement, candidateDir: _candidateDir, ...fields } = prepare;
  return {
    ...fields,
    phase: prepare.phase === "upgrade_prepare" ? "upgrade_commit" : "downgrade_commit",
    operationDir: operation,
    manifestDigest: manifest,
    candidateDir: candidate,
    sourceDir: source,
    keyFile: key,
    ...(prepare.phase === "upgrade_prepare" ? {} : { fenceFile: fence! }),
  };
}

export function formCleanup(
  commit: CommitSecretStoreJournal,
  isV2: boolean,
  fence: SecretStoreFileIdentity,
) {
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
    fenceFile: fence,
  } as const;
}

type DigestProof = "retirement" | "manifest";
type MarkerCandidate = { readonly journal: SecretStoreJournal; readonly proof?: DigestProof };
type MarkerFacts = {
  readonly completeStage?: boolean;
  readonly journal: SecretStoreJournal | undefined;
  readonly action: RecoveryAction;
  readonly keyId: string | undefined;
  readonly keyFile: SecretStoreFileIdentity | undefined;
  readonly operation: SecretStoreFileIdentity | undefined;
  readonly rootPresent: boolean;
  readonly legacy: SecretStoreFileIdentity | undefined;
  readonly sealed: SecretStoreFileIdentity | undefined;
  readonly v1Next: SecretStoreFileIdentity | undefined;
  readonly v2Next: SecretStoreFileIdentity | undefined;
  readonly fence: SecretStoreFileIdentity | undefined;
  readonly fenceStage: SecretStoreFileIdentity | undefined;
  readonly retiree: SecretStoreFileIdentity | undefined;
  readonly retireeHasRecords: boolean;
  readonly manifest?: string | null;
  readonly retirement?: RetirementProof | null;
};
const UNREAD_DIGEST = "?".repeat(64);
const digestTemplate = `sha256:${UNREAD_DIGEST}`;

function retirementCandidates(
  journal: PrepareSecretStoreJournal | Extract<SecretStoreJournal, { cleanupOperationId: string }>,
  directory: SecretStoreFileIdentity,
  retirement: MarkerFacts["retirement"],
): ReadonlyArray<MarkerCandidate> {
  if (retirement === null) return [];
  if (retirement !== undefined) return [{ journal: { ...journal, retirement } }];
  return [
    {
      journal: { ...journal, retirement: { directory, digest: digestTemplate } },
      proof: "retirement",
    },
    {
      journal: {
        ...journal,
        retirement: { directory, digest: digestTemplate, nextDigest: digestTemplate },
      },
      proof: "retirement",
    },
  ];
}

function markerCandidates(facts: MarkerFacts): ReadonlyArray<MarkerCandidate> {
  const {
    action,
    journal,
    operation,
    rootPresent,
    keyId,
    keyFile,
    fence,
    fenceStage,
    retiree,
    retireeHasRecords,
    manifest,
    retirement,
  } = facts;
  if (typeof action !== "string" || journal === undefined || keyId === undefined) return [];
  if (
    (action === "abort-upgrade" || action === "finish-legacy-cleanup") &&
    !rootPresent &&
    operation === undefined
  )
    return [{ journal: { version: 1, phase: "legacy" } }];
  if (
    (action === "abort-downgrade" || action === "finish-v2-cleanup") &&
    !rootPresent &&
    operation === undefined
  )
    return [{ journal: { version: 1, phase: "v2", keyId } }];
  if (action === "commit-v2" || action === "commit-legacy") {
    const liveFence = action === "commit-v2" ? fence : fenceStage;
    return liveFence === undefined
      ? []
      : [
          {
            journal: formCleanup(
              journal as CommitSecretStoreJournal,
              action === "commit-v2",
              liveFence,
            ),
          },
        ];
  }
  if (
    (action === "retire-v1" || action === "retire-v2") &&
    "cleanupOperationId" in journal &&
    retiree !== undefined
  )
    return retireeHasRecords || journal.retirement === undefined
      ? retirementCandidates(journal, retiree, retirement)
      : [];
  if ((action !== "abort-upgrade" && action !== "abort-downgrade") || operation === undefined)
    return [];
  const prepare = journal as PrepareSecretStoreJournal;
  if (prepare.operationDir === undefined)
    return [{ journal: { ...prepare, operationDir: operation } }];
  const upgrading = action === "abort-upgrade";
  const candidate = upgrading ? facts.v2Next : facts.v1Next;
  if (candidate === undefined) return [];
  if (prepare.candidateDir === undefined)
    return [{ journal: { ...prepare, candidateDir: candidate } }];
  if (upgrading && fenceStage && !facts.completeStage) return [];
  const retiring =
    (!upgrading || !fenceStage) && (retireeHasRecords || prepare.retirement === undefined)
      ? retirementCandidates(prepare, candidate, retirement)
      : [];
  const source = upgrading ? facts.legacy : facts.sealed;
  if (
    prepare.retirement !== undefined ||
    (upgrading && !fenceStage) ||
    manifest === null ||
    source === undefined ||
    keyFile === undefined ||
    (!upgrading && fence === undefined)
  )
    return retiring;
  const commit = formCommit(
    prepare,
    source,
    candidate,
    operation,
    keyFile,
    manifest ?? digestTemplate,
    fence,
  );
  return [
    ...retiring,
    { journal: commit, ...(manifest === undefined ? { proof: "manifest" as const } : {}) },
  ];
}

function matchesMarkerCandidate(bytes: Buffer, candidate: MarkerCandidate) {
  const image = serializeStoreJournal(candidate.journal);
  if (candidate.proof === undefined) return matchesStoreWrite(bytes, image);
  let remaining = bytes;
  const parts = image.toString("utf8").split(UNREAD_DIGEST);
  for (const [index, part] of parts.entries()) {
    const known = Buffer.from(part);
    if (!matchesStoreWrite(remaining.subarray(0, known.length), known)) return false;
    if (remaining.length <= known.length) return true;
    if (index === parts.length - 1) return false;
    remaining = remaining.subarray(known.length);
    const digest = remaining.subarray(0, 64);
    if (!/^[a-f0-9]+$/.test(digest.toString("latin1"))) return false;
    remaining = remaining.subarray(64);
  }
  return false;
}

export function markerTempMeaning(bytes: Buffer, facts: MarkerFacts) {
  if (typeof facts.action !== "string") return { kind: "foreign" } as const;
  if (facts.action === "legacy" || facts.action === "v2") {
    return {
      kind:
        facts.keyId !== undefined &&
        matchesFirstPrepareWrite(
          bytes,
          facts.action === "legacy" ? "upgrade_prepare" : "downgrade_prepare",
          facts.keyId,
        )
          ? "owned"
          : "foreign",
    } as const;
  }
  const proofs: DigestProof[] = [];
  for (const candidate of markerCandidates(facts)) {
    if (!matchesMarkerCandidate(bytes, candidate)) continue;
    if (candidate.proof === undefined) return { kind: "owned" } as const;
    proofs.push(candidate.proof);
  }
  return proofs.length === 0
    ? ({ kind: "foreign" } as const)
    : ({ kind: "unread", proofs } as const);
}
