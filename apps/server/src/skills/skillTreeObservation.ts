import type { LibraryContentDigest } from "@t3tools/contracts/library";
import * as Schema from "effect/Schema";

import { sha256Digest } from "../library/libraryRevision.ts";
import {
  digestSkillFileDescriptors,
  SKILL_MATERIALIZATION_LIMITS,
} from "../library/librarySkillMaterializationPlan.ts";
import type { SkillTreeNative, SkillTreeStat } from "./skillTreeNative.ts";

export class SkillTreeObservationError extends Schema.TaggedError<
  SkillTreeObservationError,
  { readonly brand: unique symbol }
>()("SkillTreeObservationError", {
  reason: Schema.Literals(["changed", "cross-device", "unsupported-entry", "limit"]),
}) {
  override get message(): string {
    return `Could not observe the skill tree (${this.reason}).`;
  }
}

export type SkillTreeIdentity = Pick<SkillTreeStat, "dev" | "ino">;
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

const limits = SKILL_MATERIALIZATION_LIMITS;
const maxEntries = limits.maxFiles * (limits.maxDepth + 1);
export const sameIdentity = (left: SkillTreeIdentity, right: SkillTreeIdentity) =>
  left.dev === right.dev && left.ino === right.ino;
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

type ObservedNode =
  | {
      readonly kind: "directory";
      readonly stat: SkillTreeStat;
      readonly children: ReadonlyMap<string, ObservedNode>;
    }
  | {
      readonly kind: "file";
      readonly stat: SkillTreeStat;
    };

export function observeSkillTree(
  native: SkillTreeNative,
  parent: number,
  leaf: string,
  device: bigint,
  afterRead?: (fd: number) => void,
  expectedRoot?: SkillTreeIdentity,
): SkillTreeImage {
  const entries: TreeEntry[] = [];
  let files = 0;
  let total = 0;

  function walk(dir: number, name: string, path: string, depth: number): ObservedNode {
    const observed = native.statAt(dir, name);
    if (observed === null || (depth === 0 && expectedRoot && !sameIdentity(observed, expectedRoot)))
      throw new SkillTreeObservationError({ reason: "changed" });
    if (observed.dev !== device) throw new SkillTreeObservationError({ reason: "cross-device" });
    if (entries.length > maxEntries) throw new SkillTreeObservationError({ reason: "limit" });
    if (
      name.toLowerCase() === ".git" ||
      (observed.kind !== "directory" && observed.kind !== "file")
    ) {
      throw new SkillTreeObservationError({ reason: "unsupported-entry" });
    }

    using scope = new DisposableStack();
    const fd = holdDescriptor(
      native,
      observed.kind === "directory" ? native.openDirectory(dir, name) : native.openFile(dir, name),
      scope,
    );
    if (!sameStat(observed, native.stat(fd))) {
      throw new SkillTreeObservationError({ reason: "changed" });
    }
    let node: ObservedNode;
    if (observed.kind === "directory") {
      if (depth > limits.maxDepth) throw new SkillTreeObservationError({ reason: "limit" });
      entries.push({ ...observed, path, kind: "directory", sha256: null });
      const children = new Map<string, ObservedNode>();
      for (const child of native.names(fd)) {
        if (children.has(child)) throw new SkillTreeObservationError({ reason: "changed" });
        children.set(child, walk(fd, child, path === "" ? child : `${path}/${child}`, depth + 1));
      }
      node = { kind: "directory", stat: observed, children };
    } else {
      if (path === "" || observed.nlink !== 1) {
        throw new SkillTreeObservationError({ reason: "unsupported-entry" });
      }
      const size = Number(observed.size);
      files++;
      total += size;
      if (
        size < 0 ||
        size > limits.maxFileBytes ||
        files > limits.maxFiles ||
        total > limits.maxTotalBytes
      ) {
        throw new SkillTreeObservationError({ reason: "limit" });
      }
      const bytes = Buffer.allocUnsafe(size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const read = native.read(fd, bytes.subarray(offset));
        if (read === 0) break;
        offset += read;
      }
      if (offset !== size) throw new SkillTreeObservationError({ reason: "changed" });
      entries.push({
        ...observed,
        path,
        kind: "file",
        sha256: sha256Digest(bytes.subarray(0, size)),
      });
      node = { kind: "file", stat: observed };
    }
    afterRead?.(fd);
    if (!sameStat(observed, native.stat(fd)) || !sameStat(observed, native.statAt(dir, name))) {
      throw new SkillTreeObservationError({ reason: "changed" });
    }
    return node;
  }

  // R-74: re-verify metadata of every observed entry after the read pass so an in-place save to
  // an earlier entry during the walk fails closed without hashing the tree twice.
  function recheck(dir: number, name: string, node: ObservedNode): void {
    const current = native.statAt(dir, name);
    if (!sameStat(node.stat, current)) {
      throw new SkillTreeObservationError({ reason: "changed" });
    }
    if (node.kind === "file") {
      return;
    }
    using scope = new DisposableStack();
    const fd = holdDescriptor(native, native.openDirectory(dir, name), scope);
    if (!sameStat(node.stat, native.stat(fd))) {
      throw new SkillTreeObservationError({ reason: "changed" });
    }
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
    if (!sameStat(node.stat, native.stat(fd)) || !sameStat(node.stat, native.statAt(dir, name))) {
      throw new SkillTreeObservationError({ reason: "changed" });
    }
  }

  const root = walk(parent, leaf, "", 0);
  recheck(parent, leaf, root);
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const { dev, ino } = entries[0]!;
  return {
    kind: "tree",
    identity: { dev, ino },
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
