import type { LibraryContentDigest } from "@t3tools/contracts/library";
import * as Schema from "effect/Schema";

import { sha256Digest } from "../library/libraryRevision.ts";
import {
  createSkillTreeSiblingNameValidator,
  digestSkillFileDescriptors,
  SKILL_MATERIALIZATION_LIMITS,
} from "../library/librarySkillMaterializationPlan.ts";
import {
  SKILL_TREE_ARCHIVE_HEADER_BYTES,
  SKILL_TREE_ARCHIVE_MAX_BYTES,
  encodeSkillTreeArchive,
  isPermittedSkillTreeArchiveMode,
  maskSkillTreeArchiveMode,
  skillTreeArchiveRecordByteLength,
  validateSkillTreeArchivePath,
  type EncodedSkillTreeArchive,
  type SkillTreeArchiveEntry,
} from "./skillTreeArchive.ts";
import {
  pickSkillTreeIdentity,
  preferKnownIdentity,
  sameIdentity,
  type SkillTreeIdentity,
} from "./skillIdentity.ts";
import type { SkillTreeNative, SkillTreeStat } from "./skillTreeNative.ts";

export type LinkObservation =
  | { readonly kind: "absent" }
  | { readonly kind: "other" }
  | { readonly kind: "link"; readonly target: string; readonly identity: SkillTreeIdentity }
  | { readonly kind: "file" | "directory" | "special"; readonly identity: SkillTreeIdentity };

export function linkImage(observation: LinkObservation): string {
  if (observation.kind === "absent") return "absent";
  if (observation.kind === "link")
    return `link:${sha256Digest(observation.target).slice("sha256:".length)}`;
  return `other:${observation.kind}`;
}

export const SkillTreeObservationLimitKindSchema = Schema.Literals([
  "file-bytes",
  "total-bytes",
  "file-count",
  "entry-count",
  "depth",
  "path-length",
  "segment-length",
  "archive-bytes",
]);
export type SkillTreeObservationLimitKind = typeof SkillTreeObservationLimitKindSchema.Type;

export class SkillTreeObservationError extends Schema.TaggedError<
  SkillTreeObservationError,
  { readonly brand: unique symbol }
>()("SkillTreeObservationError", {
  reason: Schema.Literals(["changed", "cross-device", "unsupported-entry", "limit"]),
  limitKind: Schema.optional(SkillTreeObservationLimitKindSchema),
}) {
  override get message(): string {
    return this.limitKind === undefined
      ? `Could not observe the skill tree (${this.reason}).`
      : `Could not observe the skill tree (${this.reason}: ${this.limitKind}).`;
  }
}

export const isSkillTreeObservationError = Schema.is(SkillTreeObservationError);

type TreeEntry =
  | (SkillTreeStat & { readonly path: string; readonly kind: "directory"; readonly sha256: null })
  | (SkillTreeStat & {
      readonly path: string;
      readonly kind: "file";
      readonly sha256: LibraryContentDigest;
    });

export type SkillTreeImage = {
  readonly kind: "tree";
  readonly identity: SkillTreeIdentity;
  readonly digest: LibraryContentDigest;
  readonly descriptorDigest: LibraryContentDigest;
  readonly rawFingerprint: LibraryContentDigest;
  readonly entries: ReadonlyArray<TreeEntry>;
};

export type SkillTreeSummary = {
  readonly kind: "tree-summary";
  readonly identity: SkillTreeIdentity;
  readonly digest: LibraryContentDigest;
  readonly descriptorDigest: LibraryContentDigest;
  readonly rawFingerprint: LibraryContentDigest;
  readonly entryCount: number;
  readonly fileCount: number;
  readonly directoryCount: number;
  readonly totalBytes: number;
};

export function summarizeSkillTreeImage(image: SkillTreeImage): SkillTreeSummary {
  let fileCount = 0;
  let directoryCount = 0;
  let totalBytes = 0;
  for (const entry of image.entries) {
    if (entry.kind === "file") {
      fileCount += 1;
      totalBytes += Number(entry.size);
    } else {
      directoryCount += 1;
    }
  }
  return {
    kind: "tree-summary",
    identity: image.identity,
    digest: image.digest,
    descriptorDigest: image.descriptorDigest,
    rawFingerprint: image.rawFingerprint,
    entryCount: image.entries.length,
    fileCount,
    directoryCount,
    totalBytes,
  };
}

const limits = SKILL_MATERIALIZATION_LIMITS;
const maxEntries = limits.maxFiles * (limits.maxDepth + 1);
export const sameStat = (left: SkillTreeStat, right: SkillTreeStat | null): boolean =>
  right !== null &&
  sameIdentity(left, right) &&
  left.kind === right.kind &&
  left.mode === right.mode &&
  left.size === right.size &&
  left.nlink === right.nlink &&
  left.mtime === right.mtime &&
  left.ctime === right.ctime;

export function holdDescriptor(native: SkillTreeNative, fd: number, scope: DisposableStack) {
  scope.defer(() => native.close(fd));
  return fd;
}

function checkedStat(reference: SkillTreeStat, current: SkillTreeStat | null): SkillTreeStat {
  if (current === null || !sameStat(reference, current)) {
    throw new SkillTreeObservationError({ reason: "changed" });
  }
  return preferKnownIdentity(reference, current);
}

type ObservedNode = { readonly path: string; stat: SkillTreeStat } & (
  | {
      readonly kind: "directory";
      readonly children: ReadonlyMap<string, ObservedNode>;
    }
  | {
      readonly kind: "file";
      readonly sha256: LibraryContentDigest;
    }
);

export type SkillTreeCaptureResult =
  | {
      readonly kind: "captured";
      readonly image: SkillTreeImage;
      readonly archive: EncodedSkillTreeArchive;
    }
  | {
      readonly kind: "too-large";
      readonly limitBytes: number;
      readonly requiredBytes: number;
      readonly path: string;
    }
  | {
      readonly kind: "not-reproducible";
      readonly reason: "folded-sibling-collision";
      readonly path: string;
      readonly conflictingPath: string;
    };

class ArchiveTooLargeSignal {
  readonly limitBytes: number;
  readonly requiredBytes: number;
  readonly path: string;

  constructor(limitBytes: number, requiredBytes: number, path: string) {
    this.limitBytes = limitBytes;
    this.requiredBytes = requiredBytes;
    this.path = path;
  }
}

class ArchiveNotReproducibleSignal {
  readonly reason: "folded-sibling-collision";
  readonly path: string;
  readonly conflictingPath: string;

  constructor(reason: "folded-sibling-collision", path: string, conflictingPath: string) {
    this.reason = reason;
    this.path = path;
    this.conflictingPath = conflictingPath;
  }
}

function walkSkillTree(
  native: SkillTreeNative,
  parent: number,
  leaf: string,
  device: bigint,
  afterRead: ((fd: number) => void) | undefined,
  expectedRoot: SkillTreeIdentity | undefined,
  captureLimitBytes: number | undefined,
): {
  readonly image: SkillTreeImage;
  readonly capturedEntries: ReadonlyArray<SkillTreeArchiveEntry>;
} {
  const entries: TreeEntry[] = [];
  const capturedEntries: Array<SkillTreeArchiveEntry> = [];
  const siblingValidator =
    captureLimitBytes === undefined ? null : createSkillTreeSiblingNameValidator();
  let entryCount = 0;
  let files = 0;
  let total = 0;
  let archiveEncodedBytes: number = SKILL_TREE_ARCHIVE_HEADER_BYTES;

  if (
    captureLimitBytes !== undefined &&
    (!Number.isInteger(captureLimitBytes) ||
      captureLimitBytes < 0 ||
      captureLimitBytes > SKILL_TREE_ARCHIVE_MAX_BYTES)
  ) {
    throw new SkillTreeObservationError({ reason: "limit", limitKind: "archive-bytes" });
  }

  function walk(dir: number, name: string, path: string, depth: number): ObservedNode {
    const named = native.statAt(dir, name);
    const expected = depth === 0 ? expectedRoot : undefined;
    if (named === null || (expected && !sameIdentity(named, expected))) {
      throw new SkillTreeObservationError({ reason: "changed" });
    }
    const observed =
      named.birthtimeNs === undefined && expected?.birthtimeNs !== undefined
        ? { ...named, birthtimeNs: expected.birthtimeNs }
        : named;
    if (observed.dev !== device) {
      throw new SkillTreeObservationError({ reason: "cross-device" });
    }
    if (entryCount > maxEntries) {
      throw new SkillTreeObservationError({ reason: "limit", limitKind: "entry-count" });
    }
    if (
      name.toLowerCase() === ".git" ||
      (observed.kind !== "directory" && observed.kind !== "file")
    ) {
      throw new SkillTreeObservationError({ reason: "unsupported-entry" });
    }

    let fileSize = 0;
    if (observed.kind === "directory") {
      if (depth > limits.maxDepth) {
        throw new SkillTreeObservationError({ reason: "limit", limitKind: "depth" });
      }
    } else {
      if (path === "" || observed.nlink !== 1) {
        throw new SkillTreeObservationError({ reason: "unsupported-entry" });
      }
      if (observed.size < 0n || observed.size > BigInt(limits.maxFileBytes)) {
        throw new SkillTreeObservationError({ reason: "limit", limitKind: "file-bytes" });
      }
      fileSize = Number(observed.size);
      if (files + 1 > limits.maxFiles) {
        throw new SkillTreeObservationError({ reason: "limit", limitKind: "file-count" });
      }
      if (total + fileSize > limits.maxTotalBytes) {
        throw new SkillTreeObservationError({ reason: "limit", limitKind: "total-bytes" });
      }
    }

    let maskedMode = 0;
    if (captureLimitBytes !== undefined) {
      maskedMode = maskSkillTreeArchiveMode(observed.mode);
      if (!isPermittedSkillTreeArchiveMode(observed.kind, maskedMode)) {
        throw new SkillTreeObservationError({ reason: "unsupported-entry" });
      }
      const validatedPath = validateSkillTreeArchivePath(path, observed.kind);
      if (!validatedPath.ok) {
        throw new SkillTreeObservationError(
          validatedPath.limitKind !== undefined
            ? { reason: "limit", limitKind: validatedPath.limitKind }
            : { reason: "unsupported-entry" },
        );
      }
      const nextEncodedBytes =
        archiveEncodedBytes +
        skillTreeArchiveRecordByteLength(
          validatedPath.pathByteLength,
          observed.kind === "file" ? fileSize : 0,
        );
      if (nextEncodedBytes > captureLimitBytes) {
        throw new ArchiveTooLargeSignal(captureLimitBytes, nextEncodedBytes, path);
      }
      archiveEncodedBytes = nextEncodedBytes;
    }

    using scope = new DisposableStack();
    const fd = holdDescriptor(
      native,
      observed.kind === "directory" ? native.openDirectory(dir, name) : native.openFile(dir, name),
      scope,
    );
    const opened = checkedStat(observed, native.stat(fd));
    entryCount++;
    let node: ObservedNode;
    if (observed.kind === "directory") {
      if (captureLimitBytes !== undefined) {
        capturedEntries.push({ kind: "directory", path, mode: maskedMode });
      }
      const children = new Map<string, ObservedNode>();
      for (const child of native.names(fd)) {
        if (children.has(child)) {
          throw new SkillTreeObservationError({ reason: "changed" });
        }
        const childPath = path === "" ? child : `${path}/${child}`;
        if (siblingValidator !== null) {
          const collision = siblingValidator.register(path, child);
          if (collision !== null) {
            const conflictingPath =
              path === "" ? collision.existingName : `${path}/${collision.existingName}`;
            throw new ArchiveNotReproducibleSignal(
              "folded-sibling-collision",
              childPath,
              conflictingPath,
            );
          }
        }
        children.set(child, walk(fd, child, childPath, depth + 1));
      }
      node = { kind: "directory", path, stat: opened, children };
    } else {
      files += 1;
      total += fileSize;
      const bytes = Buffer.allocUnsafe(fileSize + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const read = native.read(fd, bytes.subarray(offset));
        if (read === 0) break;
        offset += read;
      }
      if (offset !== fileSize) {
        throw new SkillTreeObservationError({ reason: "changed" });
      }
      const content = bytes.subarray(0, fileSize);
      node = { kind: "file", path, stat: opened, sha256: sha256Digest(content) };
      if (captureLimitBytes !== undefined) {
        capturedEntries.push({ kind: "file", path, mode: maskedMode, bytes: content });
      }
    }
    afterRead?.(fd);
    node.stat = checkedStat(node.stat, native.stat(fd));
    node.stat = checkedStat(node.stat, native.statAt(dir, name));
    return node;
  }

  // R-74: re-verify metadata of every observed entry after the read pass so an in-place save to
  // an earlier entry during the walk fails closed without hashing the tree twice.
  function recheck(dir: number, name: string, node: ObservedNode): void {
    let stat = checkedStat(node.stat, native.statAt(dir, name));
    if (node.kind === "file") {
      entries.push({ ...stat, path: node.path, kind: "file", sha256: node.sha256 });
      return;
    }
    using scope = new DisposableStack();
    const fd = holdDescriptor(native, native.openDirectory(dir, name), scope);
    stat = checkedStat(stat, native.stat(fd));
    const seen = new Set<string>();
    for (const childName of native.names(fd)) {
      if (seen.has(childName)) {
        throw new SkillTreeObservationError({ reason: "changed" });
      }
      seen.add(childName);
      const childNode = node.children.get(childName);
      if (childNode === undefined) {
        throw new SkillTreeObservationError({ reason: "changed" });
      }
      recheck(fd, childName, childNode);
    }
    if (seen.size !== node.children.size) {
      throw new SkillTreeObservationError({ reason: "changed" });
    }
    stat = checkedStat(stat, native.stat(fd));
    stat = checkedStat(stat, native.statAt(dir, name));
    entries.push({ ...stat, path: node.path, kind: "directory", sha256: null });
  }

  const root = walk(parent, leaf, "", 0);
  recheck(parent, leaf, root);
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const image: SkillTreeImage = {
    kind: "tree",
    identity: pickSkillTreeIdentity(entries[0]!),
    digest: digestSkillTreeEntries(entries, entries[0]!.mode),
    descriptorDigest: digestSkillFileDescriptors(
      entries.flatMap((entry) =>
        entry.kind === "file"
          ? [[entry.path, entry.sha256, Number(entry.size), (entry.mode & 0o111) !== 0] as const]
          : [],
      ),
    ),
    rawFingerprint: computeRawCopyFingerprint(entries),
    entries,
  };
  return { image, capturedEntries };
}

export function observeSkillTree(
  native: SkillTreeNative,
  parent: number,
  leaf: string,
  device: bigint,
  afterRead?: (fd: number) => void,
  expectedRoot?: SkillTreeIdentity,
): SkillTreeImage {
  return walkSkillTree(native, parent, leaf, device, afterRead, expectedRoot, undefined).image;
}

export function captureSkillTree(
  native: SkillTreeNative,
  parent: number,
  leaf: string,
  device: bigint,
  options?: {
    readonly afterRead?: (fd: number) => void;
    readonly expectedRoot?: SkillTreeIdentity;
    readonly maxArchiveBytes?: number;
  },
): SkillTreeCaptureResult {
  const maxArchiveBytes = options?.maxArchiveBytes ?? SKILL_TREE_ARCHIVE_MAX_BYTES;
  try {
    const walked = walkSkillTree(
      native,
      parent,
      leaf,
      device,
      options?.afterRead,
      options?.expectedRoot,
      maxArchiveBytes,
    );
    const encoded = encodeSkillTreeArchive(walked.capturedEntries, { maxArchiveBytes });
    if (!encoded.ok) {
      if (encoded.reason === "too-large") {
        return {
          kind: "too-large",
          limitBytes: maxArchiveBytes,
          requiredBytes: maxArchiveBytes + 1,
          path: "",
        };
      }
      if (encoded.reason === "folded-sibling-collision") {
        return {
          kind: "not-reproducible",
          reason: "folded-sibling-collision",
          path: "",
          conflictingPath: "",
        };
      }
      throw new SkillTreeObservationError(
        encoded.reason === "limit-exceeded"
          ? { reason: "limit", limitKind: "path-length" }
          : { reason: "unsupported-entry" },
      );
    }
    return { kind: "captured", image: walked.image, archive: encoded.archive };
  } catch (caught) {
    if (caught instanceof ArchiveTooLargeSignal) {
      return {
        kind: "too-large",
        limitBytes: caught.limitBytes,
        requiredBytes: caught.requiredBytes,
        path: caught.path,
      };
    }
    if (caught instanceof ArchiveNotReproducibleSignal) {
      return {
        kind: "not-reproducible",
        reason: caught.reason,
        path: caught.path,
        conflictingPath: caught.conflictingPath,
      };
    }
    throw caught;
  }
}

function compareUtf8Bytes(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

function computeRawCopyFingerprint(entries: ReadonlyArray<TreeEntry>): LibraryContentDigest {
  const normalized = entries
    .map((entry) =>
      entry.kind === "directory"
        ? ([entry.path, "directory", entry.mode & 0o7777] as const)
        : ([entry.path, "file", entry.mode & 0o7777, Number(entry.size), entry.sha256] as const),
    )
    .toSorted((left, right) => compareUtf8Bytes(left[0], right[0]));
  return sha256Digest(JSON.stringify(["t3-skill-copy-raw:v1", normalized]));
}

export function digestSkillTreeEntries(entries: ReadonlyArray<TreeEntry>, rootMode: number) {
  return sha256Digest(
    JSON.stringify(
      entries.map((entry) => [
        entry.path,
        entry.kind,
        entry.dev.toString(),
        entry.ino.toString(),
        entry.path === "" ? rootMode : entry.mode,
        entry.size.toString(),
        entry.sha256,
        entry.nlink,
      ]),
    ),
  );
}
