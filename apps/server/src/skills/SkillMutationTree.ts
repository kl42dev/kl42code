// @effect-diagnostics-next-line nodeBuiltinImport:off -- Read the inherited umask in an isolated shell.
import * as NodeChildProcess from "node:child_process";
import { isPortablePackagePath, type LibraryContentDigest } from "@t3tools/contracts/library";
import { SkillOperationId } from "@t3tools/contracts/skillOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  createSkillTreeSiblingNameValidator,
  digestSkillFileDescriptors,
  SKILL_MATERIALIZATION_LIMITS as limits,
} from "../library/librarySkillMaterializationPlan.ts";
import { sha256Digest } from "../library/libraryRevision.ts";
import {
  holdParkChain,
  holdParkEndpoints,
  isSkillParkLeaf,
  isSkillParkOriginalRoot,
  SkillMutationTargetError,
  uniqueParkName,
  type ParkTreeMove,
  type ProvedParkEndpoints,
  type ProvedParkParent,
  type ProvedSetupParents,
  type ProvedTarget,
} from "./SkillMutationTarget.ts";
import {
  pickSkillTreeIdentity,
  preferKnownIdentity,
  sameIdentity,
  type SkillTreeIdentity,
} from "./skillIdentity.ts";
import { skillLeafKey } from "./skillOperationClaims.ts";
import {
  decodeSkillTreeArchive,
  maskSkillTreeArchiveMode,
  type DecodedSkillTreeArchive,
  type SkillTreeArchiveEntry,
} from "./skillTreeArchive.ts";
import {
  isSkillTreeNativeError,
  openSkillTreeNative,
  SkillTreeNativeError,
  type SkillTreeNative,
} from "./skillTreeNative.ts";
import {
  captureSkillTree,
  digestSkillTreeEntries,
  holdDescriptor,
  observeSkillTree,
  sameStat,
  SkillTreeObservationError,
  type LinkObservation,
  type SkillTreeCaptureResult,
  type SkillTreeImage,
} from "./skillTreeObservation.ts";

class SkillMutationTreeError extends Schema.TaggedError<
  SkillMutationTreeError,
  { readonly brand: unique symbol }
>()("SkillMutationTreeError", {
  reason: Schema.Literals(["conflict", "repair-required", "unsupported", "io"]),
  cause: Schema.optional(Schema.Union([SkillTreeNativeError, SkillTreeObservationError])),
}) {
  override get message(): string {
    return `The skill tree step could not finish (${this.reason}).`;
  }
}
const isObservationError = Schema.is(SkillTreeObservationError);
const isMutationError = Schema.is(SkillMutationTreeError);
const isTargetError = Schema.is(SkillMutationTargetError);

const absent = { kind: "absent" } as const;
type Absent = typeof absent;
type Link = Extract<LinkObservation, { kind: "link" }>;
type Entry = Exclude<LinkObservation, { kind: "other" }>;
export type SetupImage = readonly [SkillTreeIdentity | null, SkillTreeIdentity | null];
export type ParkParentImage = readonly [SkillTreeIdentity | null, SkillTreeIdentity | null];
export type SetupDirectoryTarget = "agents" | "agents-skills" | "claude";
export type SetupDirectoryObservation =
  | { readonly kind: "absent" }
  | {
      readonly kind: "directory";
      readonly identity: SkillTreeIdentity;
      readonly mode: number;
      readonly empty: boolean;
      readonly hasOtherEntries: boolean;
    }
  | {
      readonly kind: "unexpected";
      readonly entryKind: "file" | "link" | "special" | "cross-device" | "nested-repository";
    };
export type SetupAliasObservation =
  | Entry
  | {
      readonly kind: "unexpected";
      readonly entryKind: "cross-device";
    };
export type SetupObservation = {
  readonly boundary: SkillTreeIdentity;
  readonly agents: SetupDirectoryObservation;
  readonly agentsSkills: SetupDirectoryObservation;
  readonly claude: SetupDirectoryObservation;
  readonly claudeSkills: SetupAliasObservation;
};
export type TreePreimage = Pick<SkillTreeImage, "identity" | "digest">;
type CopyFile = { readonly path: string; readonly bytes: Uint8Array; readonly executable: boolean };
type CopyPlan = {
  readonly files: ReadonlyArray<CopyFile>;
  readonly descriptorDigest: LibraryContentDigest;
};
type Slot = {
  readonly operationId: SkillOperationId;
  readonly kind: "stage" | "quarantine" | "swap";
};
type SwapSlot = Slot & { readonly kind: "swap" };
type RootSlot = Slot & { readonly kind: "stage" | "quarantine" };
type ObserveArgs = [proof: ProvedTarget, slot?: Slot] | [proof: ProvedSetupParents, slot: RootSlot];
type Mutation<A> = Effect.Effect<A, SkillMutationTreeError>;

/** @public Consumed by S2-C when the operation handlers land. */
export class SkillMutationTree extends Context.Service<
  SkillMutationTree,
  {
    readonly observeParkParent: (
      proof: Pick<ProvedParkParent, "boundary" | "parkedRoot" | "parkedParents">,
    ) => Mutation<ParkParentImage>;
    readonly observeParkEndpoints: (proof: ProvedParkEndpoints) => Mutation<{
      readonly original: Entry | SkillTreeImage;
      readonly parked: Entry | SkillTreeImage;
    }>;
    readonly createParkParent: (
      proof: ProvedParkParent,
      expected: ParkParentImage,
    ) => Mutation<ParkParentImage>;
    readonly moveParkTree: (move: ParkTreeMove, expected: TreePreimage) => Mutation<SkillTreeImage>;
    readonly createSetupParent: (
      proof: ProvedSetupParents,
      expected: SetupImage,
    ) => Mutation<SetupImage>;
    readonly createSetupClaudeParent: (
      proof: ProvedSetupParents,
      expected: SetupImage,
    ) => Mutation<SkillTreeIdentity>;
    readonly createSetupClaudeAlias: (
      proof: ProvedSetupParents,
      expected: SetupImage,
      claudeParent: SkillTreeIdentity,
    ) => Mutation<Link>;
    readonly removeSetupClaudeAlias: (
      proof: ProvedSetupParents,
      claudeParent: SkillTreeIdentity,
      expected: Link,
    ) => Mutation<Absent>;
    readonly removeSetupDirectory: (
      proof: ProvedSetupParents,
      target: SetupDirectoryTarget,
      expected: SkillTreeIdentity,
    ) => Mutation<Absent>;
    readonly observeSetup: (
      proof: ProvedSetupParents,
      options?: { readonly includeClaude?: boolean },
    ) => Mutation<SetupObservation>;
    readonly placeLink: (
      proof: ProvedTarget,
      expected: Absent,
      materialized: string,
    ) => Mutation<Link>;
    readonly replaceLink: (
      proof: ProvedTarget,
      expected: Link,
      materialized: string,
      operationId: SkillOperationId,
    ) => Mutation<Link>;
    readonly removeLink: (proof: ProvedTarget, expected: Link) => Mutation<Absent>;
    readonly observeLink: (proof: ProvedTarget, slot?: SwapSlot) => Mutation<LinkObservation>;
    readonly observe: (...args: ObserveArgs) => Mutation<Entry | SkillTreeImage>;
    readonly captureTree: (
      proof: ProvedTarget,
      options?: {
        readonly expected?: TreePreimage;
        readonly maxArchiveBytes?: number;
      },
    ) => Mutation<SkillTreeCaptureResult>;
    readonly publishCopy: (
      proof: ProvedTarget,
      expected: Absent,
      operationId: SkillOperationId,
      plan: CopyPlan,
    ) => Mutation<SkillTreeImage>;
    readonly publishArchive: (
      proof: ProvedTarget,
      expected: Absent,
      operationId: SkillOperationId,
      archiveBytes: Uint8Array,
    ) => Mutation<SkillTreeImage>;
    readonly quarantine: (
      proof: ProvedTarget,
      expected: TreePreimage,
      operationId: SkillOperationId,
    ) => Mutation<SkillTreeImage>;
    readonly restore: (
      proof: ProvedTarget,
      expected: Absent,
      operationId: SkillOperationId,
      quarantined: TreePreimage,
    ) => Mutation<SkillTreeImage>;
    readonly discard: (
      proof: ProvedTarget | ProvedSetupParents,
      expected: TreePreimage,
      operationId: SkillOperationId,
    ) => Mutation<Absent>;
    readonly listLeftovers: (
      proof: ProvedTarget | ProvedSetupParents,
    ) => Mutation<ReadonlyArray<Slot>>;
  }
>()("t3/skills/SkillMutationTree") {}

export const BeforeSkillTreeAction = Context.Reference<Effect.Effect<void>>(
  "t3/skills/BeforeSkillTreeAction",
  { defaultValue: () => Effect.void },
);
export const LoadSkillTreeNative = Context.Reference<typeof openSkillTreeNative>(
  "t3/skills/LoadSkillTreeNative",
  { defaultValue: () => openSkillTreeNative },
);
export const SkillCopyMask = Context.Reference<number | undefined>("t3/skills/SkillCopyMask", {
  defaultValue: () => undefined,
});

type Held = { readonly native: SkillTreeNative; readonly scope: DisposableStack; changed: boolean };

function conflict(): never {
  throw new SkillMutationTreeError({ reason: "conflict" });
}

function failure(caught: unknown, changed = false): SkillMutationTreeError {
  const error = caught instanceof SuppressedError ? (caught.error as unknown) : caught;
  const cause = isSkillTreeNativeError(error) || isObservationError(error) ? error : undefined;
  if (changed) return new SkillMutationTreeError({ reason: "repair-required", cause });
  if (isMutationError(error)) return error;
  if (isTargetError(error)) {
    return error.parkReason === "cross-device"
      ? new SkillMutationTreeError({
          reason: "conflict",
          cause: new SkillTreeObservationError({ reason: "cross-device" }),
        })
      : new SkillMutationTreeError({ reason: "conflict" });
  }
  const reason =
    isSkillTreeNativeError(error) && (error.reason === "unsupported" || error.reason === "io")
      ? error.reason
      : cause === undefined
        ? "io"
        : "conflict";
  return new SkillMutationTreeError({ reason, cause });
}

const setupIdentity = ({ dev, ino }: SkillTreeIdentity) => ({ dev, ino });
const setupNames = [".agents", "skills"] as const;
const CLAUDE_DIRECTORY_NAME = ".claude";
const CLAUDE_SKILLS_NAME = "skills";
const CLAUDE_ALIAS_TARGET = "../.agents/skills";
const slotNamePattern = /^\.t3-skill-(stage|quarantine|swap)-([a-f0-9]{32})$/u;
const isOperationId = Schema.is(SkillOperationId);

function slotName(kind: Slot["kind"], operationId: SkillOperationId) {
  if (!isOperationId(operationId)) conflict();
  return `.t3-skill-${kind}-${operationId}`;
}

function rejectRepository(native: SkillTreeNative, fd: number) {
  if (native.statAt(fd, ".git") !== null) conflict();
}

function holdBoundary(held: Held, boundary: ProvedTarget["boundary"]) {
  const fd = holdDescriptor(held.native, held.native.openRoot(boundary.path), held.scope);
  if (!sameIdentity(held.native.stat(fd), boundary.identity)) conflict();
  return fd;
}

function holdDirectoryWithStat(
  held: Held,
  parent: number,
  name: string,
  expected: SkillTreeIdentity,
  device: bigint,
  scope = held.scope,
) {
  const fd = holdDescriptor(held.native, held.native.openDirectory(parent, name), scope);
  const observed = held.native.stat(fd);
  if (observed.dev !== device) throw new SkillTreeObservationError({ reason: "cross-device" });
  if (!sameIdentity(observed, expected)) conflict();
  rejectRepository(held.native, fd);
  return { fd, stat: observed };
}

function holdDirectory(
  held: Held,
  parent: number,
  name: string,
  expected: SkillTreeIdentity,
  device: bigint,
  scope = held.scope,
) {
  return holdDirectoryWithStat(held, parent, name, expected, device, scope).fd;
}

function newDirectory(
  held: Held,
  parent: number,
  name: string,
  device: bigint,
  scope = held.scope,
) {
  const { native } = held;
  native.mkdir(parent, name);
  held.changed = true;
  const observed = native.statAt(parent, name);
  if (observed?.kind !== "directory" || (observed.mode & ~0o2000) !== 0o700) conflict();
  const { fd, stat: opened } = holdDirectoryWithStat(held, parent, name, observed, device, scope);
  if (opened.mode !== observed.mode) conflict();
  return { fd, identity: pickSkillTreeIdentity(observed), inheritedSgid: opened.mode & 0o2000 };
}

function newSetupDirectory(
  held: Held,
  parent: number,
  name: string,
  device: bigint,
  mask: number,
  requiresWritableChild: boolean,
) {
  const { native } = held;
  const targetPermissions = 0o777 & ~mask;
  const requiredOwnerBits = requiresWritableChild ? 0o700 : 0o500;
  if ((targetPermissions & requiredOwnerBits) !== requiredOwnerBits) {
    conflict();
  }
  // Fixed-name mkdirat returns no inode, leaving a checkout-local replacement window before statAt within the held checkout.
  native.mkdir(parent, name);
  held.changed = true;
  const observed = native.statAt(parent, name);
  if (
    observed?.kind !== "directory" ||
    (observed.mode & ~0o2700) !== 0 ||
    (observed.mode & 0o500) !== 0o500
  ) {
    conflict();
  }
  const { fd, stat: createdStat } = holdDirectoryWithStat(held, parent, name, observed, device);
  const created = preferKnownIdentity(createdStat, observed);
  const inheritedSgid = createdStat.mode & 0o2000;
  native.chmod(fd, inheritedSgid | targetPermissions);
  native.sync(fd);
  native.sync(parent);
  const after = native.statAt(parent, name);
  if (
    after?.kind !== "directory" ||
    !sameIdentity(created, after) ||
    (after.mode & ~0o2000) !== targetPermissions ||
    (inheritedSgid !== 0 && (after.mode & 0o2000) !== inheritedSgid)
  ) {
    conflict();
  }
  rejectRepository(native, fd);
  return { fd, identity: pickSkillTreeIdentity(preferKnownIdentity(after, created)) };
}

function verifyParentImage(parents: ProvedSetupParents["parents"], expected: SetupImage) {
  for (const [index, proved] of parents.entries()) {
    const before = expected[index] ?? null;
    if (
      proved === null ? before !== null : before === null || !sameIdentity(proved.identity, before)
    ) {
      conflict();
    }
  }
}

function inspectSetupLeafDirectory(
  native: SkillTreeNative,
  parent: number,
  name: string,
  device: bigint,
): SetupDirectoryObservation {
  const observed = native.statAt(parent, name);
  if (observed === null) {
    return absent;
  }
  if (observed.kind !== "directory") {
    return { kind: "unexpected", entryKind: observed.kind };
  }
  if (observed.dev !== device) {
    return { kind: "unexpected", entryKind: "cross-device" };
  }
  using scope = new DisposableStack();
  const fd = holdDescriptor(native, native.openDirectory(parent, name), scope);
  if (!sameIdentity(native.stat(fd), observed)) {
    conflict();
  }
  if (native.statAt(fd, ".git") !== null) {
    return { kind: "unexpected", entryKind: "nested-repository" };
  }
  let empty = true;
  for (const _entryName of native.names(fd)) {
    empty = false;
    break;
  }
  return {
    kind: "directory",
    identity: setupIdentity(observed),
    mode: observed.mode,
    empty,
    hasOtherEntries: !empty,
  };
}

function inspectSetupParentAndChild<Child extends { readonly kind: string }>(
  native: SkillTreeNative,
  root: number,
  name: string,
  childName: string,
  device: bigint,
  inspectChild: (parentFd: number) => Child,
  absentChild: Child,
): { readonly parent: SetupDirectoryObservation; readonly child: Child } {
  const observed = native.statAt(root, name);
  if (observed === null) {
    return { parent: absent, child: absentChild };
  }
  if (observed.kind !== "directory") {
    return { parent: { kind: "unexpected", entryKind: observed.kind }, child: absentChild };
  }
  if (observed.dev !== device) {
    return { parent: { kind: "unexpected", entryKind: "cross-device" }, child: absentChild };
  }
  using scope = new DisposableStack();
  const fd = holdDescriptor(native, native.openDirectory(root, name), scope);
  if (!sameIdentity(native.stat(fd), observed)) {
    conflict();
  }
  if (native.statAt(fd, ".git") !== null) {
    return { parent: { kind: "unexpected", entryKind: "nested-repository" }, child: absentChild };
  }
  const child = inspectChild(fd);
  const childPresent = child.kind !== "absent";
  let hasOtherEntries = false;
  for (const entryName of native.names(fd)) {
    if (entryName !== childName) {
      hasOtherEntries = true;
      break;
    }
  }
  return {
    parent: {
      kind: "directory",
      identity: setupIdentity(observed),
      mode: observed.mode,
      empty: !hasOtherEntries && !childPresent,
      hasOtherEntries,
    },
    child,
  };
}

function readEntry(native: SkillTreeNative, parent: number, leaf: string): Entry {
  const stat = native.statAt(parent, leaf);
  if (stat === null) return absent;
  if (stat.kind !== "link") return { kind: stat.kind, identity: pickSkillTreeIdentity(stat) };
  if (stat.nlink !== 1) conflict();
  const target = native.readlink(parent, leaf);
  if (!sameStat(stat, native.statAt(parent, leaf))) conflict();
  return { kind: "link", identity: pickSkillTreeIdentity(stat), target };
}

function sameEntry(left: Entry, right: Entry): boolean {
  if (left.kind === "absent" || right.kind === "absent") return left.kind === right.kind;
  return (
    left.kind === right.kind &&
    sameIdentity(left.identity, right.identity) &&
    (left.kind !== "link" || (right.kind === "link" && left.target === right.target))
  );
}

function readTarget(native: SkillTreeNative, parent: number, proof: ProvedTarget) {
  const entry = readEntry(native, parent, proof.leaf);
  const expected = proof.entry;
  if (expected.kind === "absent") {
    if (entry.kind !== "absent") conflict();
  } else {
    const type =
      expected.type === "SymbolicLink"
        ? "link"
        : expected.type === "Directory"
          ? "directory"
          : expected.type === "File"
            ? "file"
            : "special";
    if (
      entry.kind !== type ||
      !sameIdentity(entry.identity, expected.identity) ||
      entry.identity.dev !== proof.boundary.identity.dev ||
      (entry.kind === "link" && entry.target !== expected.linkTarget)
    )
      conflict();
  }
  return entry;
}

function expectAbsent(native: SkillTreeNative, parent: number, name: string) {
  if (native.statAt(parent, name) !== null) conflict();
}

function expectParkAbsent(native: SkillTreeNative, parent: number, name: string) {
  if (uniqueParkName(native, parent, name) !== null) conflict();
  expectAbsent(native, parent, name);
}

function checkParkChain(native: SkillTreeNative, chain: ReturnType<typeof holdParkChain>) {
  for (const fd of chain.descriptors) rejectRepository(native, fd);
  if (chain.missing !== null) expectParkAbsent(native, chain.parent, chain.missing);
}

function readLink(native: SkillTreeNative, parent: number, name: string, target: string) {
  const entry = readEntry(native, parent, name);
  if (
    entry.kind !== "link" ||
    entry.target !== target ||
    entry.identity.dev !== native.stat(parent).dev
  )
    conflict();
  return entry;
}

function expectTree(image: SkillTreeImage, expected: TreePreimage) {
  if (!sameIdentity(image.identity, expected.identity) || image.digest !== expected.digest)
    conflict();
  return image;
}

function readParkTree(
  native: SkillTreeNative,
  parent: number,
  leaf: string,
  device: bigint,
  root: SkillTreeIdentity,
  afterRead?: (fd: number) => void,
) {
  const image = observeSkillTree(native, parent, leaf, device, afterRead, root);
  return { ...image, identity: pickSkillTreeIdentity(preferKnownIdentity(image.identity, root)) };
}

function readTree(native: SkillTreeNative, parent: number, proof: ProvedTarget, sync = false) {
  const entry = readTarget(native, parent, proof);
  if (entry.kind !== "directory") conflict();
  const image = observeSkillTree(
    native,
    parent,
    proof.leaf,
    entry.identity.dev,
    sync ? native.sync : undefined,
  );
  if (!sameIdentity(image.identity, entry.identity)) conflict();
  const definition = proof.sourceDefinition;
  if (
    definition !== null &&
    !image.entries.some(
      (item) =>
        item.kind === "file" &&
        item.path === definition.name &&
        sameIdentity(item, definition.identity),
    )
  )
    conflict();
  return image;
}

type CopyDirectory = Map<string, CopyFile | CopyDirectory>;

function prepareCopy(plan: CopyPlan) {
  if (plan.files.length > limits.maxFiles || plan.files.length === 0) conflict();
  const root: CopyDirectory = new Map();
  const siblingValidator = createSkillTreeSiblingNameValidator();
  let bytes = 0;
  let count = 1;
  for (const file of plan.files) {
    const segments = file.path.split("/");
    bytes += file.bytes.byteLength;
    if (
      !isPortablePackagePath(file.path) ||
      segments.length - 1 > limits.maxDepth ||
      segments.some((segment) => segment.toLowerCase() === ".git") ||
      file.bytes.byteLength > limits.maxFileBytes ||
      bytes > limits.maxTotalBytes
    )
      conflict();
    const leaf = segments.pop()!;
    let parent = root;
    let parentPath = "";
    for (const name of segments) {
      if (siblingValidator.register(parentPath, name) !== null) conflict();
      let existing = parent.get(name);
      if (existing === undefined) {
        existing = new Map();
        parent.set(name, existing);
        count++;
      }
      if (!(existing instanceof Map)) conflict();
      parent = existing;
      parentPath = parentPath === "" ? name : `${parentPath}/${name}`;
    }
    if (siblingValidator.register(parentPath, leaf) !== null) conflict();
    if (parent.has(leaf)) conflict();
    parent.set(leaf, file);
    count++;
  }
  if (
    digestSkillFileDescriptors(
      plan.files.map(({ path, bytes, executable }) => [
        path,
        sha256Digest(bytes),
        bytes.byteLength,
        executable,
      ]),
    ) !== plan.descriptorDigest
  )
    conflict();
  return { root, count };
}

let copyMaskProbes = 0;

export function getCopyMaskProbeCount(): number {
  return copyMaskProbes;
}

export function readCopyMask(): number {
  copyMaskProbes += 1;
  const mask = NodeChildProcess.execFileSync("/bin/sh", ["-c", "umask"], {
    encoding: "utf8",
    env: {},
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (!/^[0-7]{3,4}$/u.test(mask)) throw new SkillTreeNativeError({ call: "umask", reason: "io" });
  return Number.parseInt(mask, 8);
}

function resolveCopyMask(mask: number): number {
  if (!Number.isInteger(mask) || mask < 0 || mask > 0o777) {
    throw new SkillTreeNativeError({ call: "umask", reason: "io" });
  }
  return mask;
}

function writeCopy(held: Held, parent: number, copy: CopyDirectory, device: bigint, mask: number) {
  const { native } = held;
  for (const [name, entry] of copy) {
    using scope = new DisposableStack();
    if (entry instanceof Map) {
      const child = newDirectory(held, parent, name, device, scope);
      writeCopy(held, child.fd, entry, device, mask);
      native.chmod(child.fd, (native.stat(child.fd).mode & 0o2000) | (0o777 & ~mask));
      native.sync(child.fd);
    } else {
      const mode = (entry.executable ? 0o777 : 0o666) & ~mask;
      const fd = holdDescriptor(native, native.create(parent, name, mode), scope);
      const opened = native.stat(fd);
      if (opened.dev !== device || opened.kind !== "file" || opened.nlink !== 1) conflict();
      native.chmod(fd, mode);
      const bytes = Buffer.from(entry.bytes);
      for (let offset = 0; offset < bytes.length;) {
        const written = native.write(fd, bytes.subarray(offset));
        if (written === 0) throw new SkillTreeNativeError({ call: "write", reason: "io" });
        offset += written;
      }
      native.sync(fd);
    }
  }
}

type ArchiveFileNode = {
  readonly kind: "file";
  readonly mode: number;
  readonly bytes: Uint8Array;
};
type ArchiveDirectoryNode = {
  readonly kind: "directory";
  readonly mode: number;
  readonly children: Map<string, ArchiveDirectoryNode | ArchiveFileNode>;
};

function prepareArchiveTree(archive: DecodedSkillTreeArchive): {
  readonly root: ArchiveDirectoryNode;
  readonly rootMode: number;
  readonly entriesByPath: ReadonlyMap<string, SkillTreeArchiveEntry>;
  readonly fileDigests: ReadonlyMap<string, LibraryContentDigest>;
} {
  const rootEntry = archive.entries[0];
  if (rootEntry === undefined || rootEntry.kind !== "directory" || rootEntry.path !== "") {
    conflict();
  }
  const rootMode = maskSkillTreeArchiveMode(rootEntry.mode);
  const root: ArchiveDirectoryNode = { kind: "directory", mode: rootMode, children: new Map() };
  const directories = new Map<string, ArchiveDirectoryNode>([["", root]]);
  const entriesByPath = new Map<string, SkillTreeArchiveEntry>([["", rootEntry]]);
  const fileDigests = new Map<string, LibraryContentDigest>();

  for (const entry of archive.entries.slice(1)) {
    const slash = entry.path.lastIndexOf("/");
    const parentPath = slash < 0 ? "" : entry.path.slice(0, slash);
    const name = slash < 0 ? entry.path : entry.path.slice(slash + 1);
    const parentNode = directories.get(parentPath);
    if (parentNode === undefined || parentNode.children.has(name)) {
      conflict();
    }
    const mode = maskSkillTreeArchiveMode(entry.mode);
    if (entry.kind === "directory") {
      const node: ArchiveDirectoryNode = { kind: "directory", mode, children: new Map() };
      parentNode.children.set(name, node);
      directories.set(entry.path, node);
    } else {
      parentNode.children.set(name, { kind: "file", mode, bytes: entry.bytes });
      fileDigests.set(entry.path, sha256Digest(entry.bytes));
    }
    entriesByPath.set(entry.path, entry);
  }
  return { root, rootMode, entriesByPath, fileDigests };
}

function writeArchiveTree(
  held: Held,
  parent: number,
  directory: ArchiveDirectoryNode,
  device: bigint,
  parentPath: string,
  inheritedSgidByPath: Map<string, number>,
) {
  const { native } = held;
  for (const [name, node] of directory.children) {
    using scope = new DisposableStack();
    if (node.kind === "directory") {
      const childPath = parentPath === "" ? name : `${parentPath}/${name}`;
      const child = newDirectory(held, parent, name, device, scope);
      inheritedSgidByPath.set(childPath, child.inheritedSgid);
      writeArchiveTree(held, child.fd, node, device, childPath, inheritedSgidByPath);
      native.chmod(child.fd, child.inheritedSgid | (node.mode & 0o777));
      native.sync(child.fd);
    } else {
      const mode = node.mode & 0o777;
      const fd = holdDescriptor(native, native.create(parent, name, 0o600), scope);
      const opened = native.stat(fd);
      if (opened.dev !== device || opened.kind !== "file" || opened.nlink !== 1) {
        conflict();
      }
      const bytes = Buffer.from(node.bytes.buffer, node.bytes.byteOffset, node.bytes.byteLength);
      for (let offset = 0; offset < bytes.length;) {
        const written = native.write(fd, bytes.subarray(offset));
        if (written === 0) {
          throw new SkillTreeNativeError({ call: "write", reason: "io" });
        }
        offset += written;
      }
      native.chmod(fd, mode);
      native.sync(fd);
    }
  }
}

function verifyStagedArchive(
  staged: SkillTreeImage,
  entriesByPath: ReadonlyMap<string, SkillTreeArchiveEntry>,
  fileDigests: ReadonlyMap<string, LibraryContentDigest>,
  inheritedSgidByPath: ReadonlyMap<string, number>,
) {
  const expectedRootSgid = inheritedSgidByPath.get("");
  if (
    expectedRootSgid === undefined ||
    staged.entries.length !== entriesByPath.size ||
    staged.entries[0]!.mode !== (expectedRootSgid | 0o700)
  ) {
    conflict();
  }
  for (const item of staged.entries.slice(1)) {
    const expected = entriesByPath.get(item.path);
    if (expected === undefined) {
      conflict();
    }
    const expectedMode = maskSkillTreeArchiveMode(expected.mode);
    if (item.kind === "directory") {
      const expectedSgid = inheritedSgidByPath.get(item.path);
      if (
        expected.kind !== "directory" ||
        expectedSgid === undefined ||
        item.mode !== (expectedSgid | expectedMode)
      ) {
        conflict();
      }
    } else {
      if (
        expected.kind !== "file" ||
        item.mode !== expectedMode ||
        item.size !== BigInt(expected.bytes.byteLength) ||
        item.sha256 !== fileDigests.get(item.path)
      ) {
        conflict();
      }
    }
  }
}

function discardTree(held: Held, parent: number, slot: string, image: SkillTreeImage) {
  const { native } = held;
  type Item = SkillTreeImage["entries"][number];
  const children = new Map<string, Array<{ name: string; item: Item }>>();
  for (const item of image.entries.slice(1)) {
    const slash = item.path.lastIndexOf("/");
    const directory = slash < 0 ? "" : item.path.slice(0, slash);
    const entry = { name: item.path.slice(slash + 1), item };
    const current = children.get(directory);
    if (current === undefined) children.set(directory, [entry]);
    else current.push(entry);
  }
  function remove(dir: number, name: string, item: Item) {
    if (!sameStat(item, native.statAt(dir, name))) conflict();
    if (item.kind === "directory") {
      using scope = new DisposableStack();
      const fd = holdDescriptor(native, native.openDirectory(dir, name), scope);
      if (!sameStat(item, native.stat(fd))) conflict();
      if ((item.mode & 0o700) !== 0o700) {
        native.chmod(fd, item.mode | 0o700);
        held.changed = true;
      }
      for (const child of children.get(item.path) ?? []) remove(fd, child.name, child.item);
      native.sync(fd);
      const current = native.statAt(dir, name);
      if (current?.kind !== "directory" || !sameIdentity(current, item)) conflict();
      native.unlink(dir, name, "directory");
      held.changed = true;
    } else {
      native.unlink(dir, name, "file");
      held.changed = true;
    }
  }
  remove(parent, slot, image.entries[0]!);
  native.sync(parent);
  expectAbsent(native, parent, slot);
  return absent;
}

const make = Effect.gen(function* () {
  const beforeAction = yield* BeforeSkillTreeAction;
  const load = yield* LoadSkillTreeNative;
  const configuredMask = yield* SkillCopyMask;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const checked = <A>(held: Held, action: () => A) =>
    Effect.try({ try: action, catch: (error) => failure(error, held.changed) });
  const run = <A>(prepare: (held: Held) => () => A) =>
    Effect.acquireUseRelease(
      Effect.try({
        try: (): Held => {
          const scope = new DisposableStack();
          const { native } = scope.use(load(platform, architecture));
          return { native, scope, changed: false };
        },
        catch: (error) => failure(error),
      }),
      (held) =>
        Effect.gen(function* () {
          const act = yield* checked(held, () => prepare(held));
          yield* beforeAction;
          return yield* checked(held, act);
        }),
      (held) => checked(held, () => held.scope.dispose()),
    );
  const atBoundary = <A>(
    proof: ProvedTarget | ProvedSetupParents,
    act: (held: Held, root: number) => A,
  ) =>
    run((held) => {
      const root = holdBoundary(held, proof.boundary);
      return () => act(held, root);
    });
  const atRoot = <A>(
    proof: ProvedTarget | ProvedSetupParents,
    act: (held: Held, root: number, parent: number) => A,
  ) =>
    run((held) => {
      const root = holdBoundary(held, proof.boundary);
      const device = proof.boundary.identity.dev;
      const names = "rootKind" in proof ? proof.rootKind.split("/") : setupNames;
      const opened: number[] = [];
      let parent = root;
      if (names.length !== proof.parents.length) conflict();
      for (const [index, name] of names.entries()) {
        const expected = proof.parents[index];
        if (expected == null) break;
        parent = holdDirectory(held, parent, name, expected.identity, device);
        opened.push(parent);
      }
      if ("rootKind" in proof) {
        if (
          proof.leaf.toLowerCase() === ".git" ||
          slotNamePattern.test(proof.leaf.toLowerCase()) ||
          opened.length !== names.length ||
          !sameIdentity(held.native.stat(parent), proof.parent.identity)
        ) {
          conflict();
        }
      }
      return () => {
        for (const fd of opened) rejectRepository(held.native, fd);
        return act(held, root, parent);
      };
    });

  const atParkEndpoints = <A>(
    proof: ProvedParkEndpoints,
    act: (
      held: Held,
      original: ReturnType<typeof holdParkChain>,
      parked: ReturnType<typeof holdParkChain>,
    ) => A,
  ) =>
    run((held) => {
      if (
        !isSkillParkLeaf(proof.leaf) ||
        proof.parkedRoot !== ".agents/skills-off" ||
        !isSkillParkOriginalRoot(proof.destination.kind, proof.originalRoot)
      )
        conflict();
      const root = holdBoundary(held, proof.boundary);
      const { original, parked } = holdParkEndpoints(
        held.native,
        held.scope,
        root,
        proof.boundary,
        proof.originalRoot,
        proof,
      );
      return () => {
        checkParkChain(held.native, original);
        checkParkChain(held.native, parked);
        return act(held, original, parked);
      };
    });

  const observeParkParent: SkillMutationTree["Service"]["observeParkParent"] = Effect.fn(
    "SkillMutationTree.observeParkParent",
  )(function* (proof) {
    return yield* run((held) => {
      if (proof.parkedRoot !== ".agents/skills-off") conflict();
      const root = holdBoundary(held, proof.boundary);
      // An unmarked mkdir can have advanced the chain since this boundary was sealed.
      const chain = holdParkChain(held.native, held.scope, root, proof.boundary, proof.parkedRoot);
      return () => {
        checkParkChain(held.native, chain);
        return [chain.parents[0]?.identity ?? null, chain.parents[1]?.identity ?? null] as const;
      };
    });
  });

  const observeParkEndpoints = Effect.fn("SkillMutationTree.observeParkEndpoints")(function* (
    proof: ProvedParkEndpoints,
  ) {
    return yield* atParkEndpoints(proof, (held, original, parked) => {
      const { native } = held;
      const { leaf } = proof;
      const device = proof.boundary.identity.dev;
      const entryAt = (chain: ReturnType<typeof holdParkChain>) => {
        checkParkChain(native, chain);
        if (chain.missing !== null) return absent;
        const name = uniqueParkName(native, chain.parent, leaf);
        if (name !== null && name !== leaf) conflict();
        const entry = readEntry(native, chain.parent, leaf);
        if ((name === null) !== (entry.kind === "absent")) conflict();
        if (entry.kind !== "absent" && entry.identity.dev !== device)
          throw new SkillTreeObservationError({ reason: "cross-device" });
        return entry;
      };
      const inspect = (chain: ReturnType<typeof holdParkChain>, entry: Entry) => {
        if (entry.kind !== "directory") return entry;
        const { fd, stat } = holdDirectoryWithStat(
          held,
          chain.parent,
          leaf,
          entry.identity,
          device,
        );
        const image = readParkTree(
          native,
          chain.parent,
          leaf,
          device,
          preferKnownIdentity<SkillTreeIdentity>(stat, entry.identity),
        );
        rejectRepository(native, fd);
        return image;
      };
      const originalEntry = entryAt(original);
      const parkedEntry = entryAt(parked);
      const images = {
        original: inspect(original, originalEntry),
        parked: inspect(parked, parkedEntry),
      };
      const sameEndpoint = (image: ReturnType<typeof inspect>, current: Entry) =>
        sameEntry(
          image.kind === "tree" ? { kind: "directory", identity: image.identity } : image,
          current,
        );
      if (
        !sameEndpoint(images.original, entryAt(original)) ||
        !sameEndpoint(images.parked, entryAt(parked))
      )
        conflict();
      return images;
    });
  });

  const createParkParent = Effect.fn("SkillMutationTree.createParkParent")(function* (
    proof: ProvedParkParent,
    expected: ParkParentImage,
  ) {
    return yield* run((held) => {
      if (proof.parkedRoot !== ".agents/skills-off") conflict();
      verifyParentImage(proof.parkedParents, expected);
      const root = holdBoundary(held, proof.boundary);
      const chain = holdParkChain(
        held.native,
        held.scope,
        root,
        proof.boundary,
        proof.parkedRoot,
        proof.parkedParents,
      );
      verifyParentImage([chain.parents[0]!, chain.parents[1]!], expected);
      return () => {
        checkParkChain(held.native, chain);
        if (chain.missing === null) conflict();
        const mask = resolveCopyMask(configuredMask ?? readCopyMask());
        const created = newSetupDirectory(
          held,
          chain.parent,
          chain.missing,
          proof.boundary.identity.dev,
          mask,
          true,
        );
        if (uniqueParkName(held.native, chain.parent, chain.missing) !== chain.missing) conflict();
        if (chain.missing === ".agents") {
          expectParkAbsent(held.native, created.fd, "skills-off");
          return [created.identity, null] as const;
        }
        return [
          preferKnownIdentity(chain.parents[0]!.identity, expected[0]!),
          created.identity,
        ] as const;
      };
    });
  });

  const moveParkTree = Effect.fn("SkillMutationTree.moveParkTree")(function* (
    move: ParkTreeMove,
    expected: TreePreimage,
  ) {
    return yield* atParkEndpoints(move, (held, original, parked) => {
      const { native } = held;
      if (
        original.missing !== null ||
        parked.missing !== null ||
        !sameIdentity(move.sourceIdentity, expected.identity)
      )
        conflict();
      const [from, to] =
        move.direction === "park"
          ? [original.parent, parked.parent]
          : [parked.parent, original.parent];
      const device = move.boundary.identity.dev;
      const { leaf, sourceDefinition } = move;
      if (uniqueParkName(native, from, leaf) !== leaf) conflict();
      const reviewed = preferKnownIdentity(move.sourceIdentity, expected.identity);
      const { fd: skill, stat } = holdDirectoryWithStat(held, from, leaf, reviewed, device);
      const opened = preferKnownIdentity<SkillTreeIdentity>(stat, reviewed);
      const checkDefinition = (identity: SkillTreeIdentity) => {
        if (
          sourceDefinition.name.toLowerCase() !== "skill.md" ||
          uniqueParkName(native, skill, "SKILL.md") !== sourceDefinition.name
        )
          conflict();
        const named = native.statAt(skill, sourceDefinition.name);
        if (named !== null && named.dev !== device)
          throw new SkillTreeObservationError({ reason: "cross-device" });
        if (named?.kind !== "file" || named.nlink !== 1 || !sameIdentity(named, identity))
          conflict();
        return preferKnownIdentity<SkillTreeIdentity>(named, identity);
      };
      const definition = checkDefinition(sourceDefinition.identity);
      const before = expectTree(
        readParkTree(native, from, leaf, device, opened, native.sync),
        expected,
      );
      const measuredDefinition = before.entries.find(
        (entry) => entry.kind === "file" && entry.path === sourceDefinition.name,
      );
      if (measuredDefinition === undefined || !sameIdentity(measuredDefinition, definition))
        conflict();
      checkParkChain(native, original);
      checkParkChain(native, parked);
      rejectRepository(native, skill);
      checkDefinition(preferKnownIdentity<SkillTreeIdentity>(measuredDefinition, definition));
      expectParkAbsent(native, to, leaf);
      const named = native.statAt(from, leaf);
      if (named !== null && named.dev !== device)
        throw new SkillTreeObservationError({ reason: "cross-device" });
      if (named?.kind !== "directory" || !sameIdentity(named, before.identity)) conflict();
      const published = preferKnownIdentity<SkillTreeIdentity>(named, before.identity);
      native.rename(from, leaf, to, leaf, "exclusive");
      held.changed = true;
      native.sync(to);
      native.sync(from);
      expectParkAbsent(native, from, leaf);
      if (uniqueParkName(native, to, leaf) !== leaf) conflict();
      return expectTree(readParkTree(native, to, leaf, device, published), expected);
    });
  });

  const createSetupParent = Effect.fn("SkillMutationTree.createSetupParent")(function* (
    proof: ProvedSetupParents,
    expected: SetupImage,
  ) {
    return yield* atRoot(proof, (held, _root, parent) => {
      const { native } = held;
      verifyParentImage(proof.parents, expected);
      const index = expected[0] === null ? 0 : 1;
      if (expected[1] !== null) conflict();
      const mask = resolveCopyMask(configuredMask ?? readCopyMask());
      const name = setupNames[index];
      expectAbsent(native, parent, name);
      const created = newSetupDirectory(
        held,
        parent,
        name,
        proof.boundary.identity.dev,
        mask,
        index === 0,
      );
      if (index === 0) expectAbsent(native, created.fd, "skills");
      return index === 0
        ? ([setupIdentity(created.identity), null] as const)
        : ([expected[0], setupIdentity(created.identity)] as const);
    });
  });

  const createSetupClaudeParent = Effect.fn("SkillMutationTree.createSetupClaudeParent")(function* (
    proof: ProvedSetupParents,
    expected: SetupImage,
  ) {
    return yield* atRoot(proof, (held, root) => {
      const { native } = held;
      verifyParentImage(proof.parents, expected);
      if (expected[0] === null || expected[1] === null) {
        conflict();
      }
      const mask = resolveCopyMask(configuredMask ?? readCopyMask());
      expectAbsent(native, root, CLAUDE_DIRECTORY_NAME);
      const created = newSetupDirectory(
        held,
        root,
        CLAUDE_DIRECTORY_NAME,
        proof.boundary.identity.dev,
        mask,
        true,
      );
      expectAbsent(native, created.fd, CLAUDE_SKILLS_NAME);
      return setupIdentity(created.identity);
    });
  });

  const createSetupClaudeAlias = Effect.fn("SkillMutationTree.createSetupClaudeAlias")(function* (
    proof: ProvedSetupParents,
    expected: SetupImage,
    claudeParent: SkillTreeIdentity,
  ) {
    return yield* run((held) => {
      const root = holdBoundary(held, proof.boundary);
      const device = proof.boundary.identity.dev;
      verifyParentImage(proof.parents, expected);
      if (
        expected[0] === null ||
        expected[1] === null ||
        proof.parents[0] === null ||
        proof.parents[1] === null
      ) {
        conflict();
      }
      const agentsFd = holdDirectory(held, root, setupNames[0], proof.parents[0].identity, device);
      const skillsFd = holdDirectory(
        held,
        agentsFd,
        setupNames[1],
        proof.parents[1].identity,
        device,
      );
      const claudeFd = holdDirectory(held, root, CLAUDE_DIRECTORY_NAME, claudeParent, device);
      return () => {
        const { native } = held;
        rejectRepository(native, agentsFd);
        rejectRepository(native, skillsFd);
        rejectRepository(native, claudeFd);
        expectAbsent(native, claudeFd, CLAUDE_SKILLS_NAME);
        // Fixed-name symlinkat returns no inode, leaving a checkout-local replacement window before readLink within the held checkout.
        native.symlink(CLAUDE_ALIAS_TARGET, claudeFd, CLAUDE_SKILLS_NAME);
        held.changed = true;
        const created = readLink(native, claudeFd, CLAUDE_SKILLS_NAME, CLAUDE_ALIAS_TARGET);
        native.sync(claudeFd);
        const after = readLink(native, claudeFd, CLAUDE_SKILLS_NAME, CLAUDE_ALIAS_TARGET);
        if (!sameEntry(created, after)) {
          conflict();
        }
        return { ...after, identity: setupIdentity(after.identity) };
      };
    });
  });

  const removeSetupClaudeAlias = Effect.fn("SkillMutationTree.removeSetupClaudeAlias")(function* (
    proof: ProvedSetupParents,
    claudeParent: SkillTreeIdentity,
    expected: Link,
  ) {
    return yield* run((held) => {
      const root = holdBoundary(held, proof.boundary);
      const device = proof.boundary.identity.dev;
      const claudeFd = holdDirectory(held, root, CLAUDE_DIRECTORY_NAME, claudeParent, device);
      return () => {
        const { native } = held;
        rejectRepository(native, claudeFd);
        if (
          expected.kind !== "link" ||
          expected.target !== CLAUDE_ALIAS_TARGET ||
          expected.identity.dev !== device
        ) {
          conflict();
        }
        if (!sameEntry(readEntry(native, claudeFd, CLAUDE_SKILLS_NAME), expected)) {
          conflict();
        }
        // Fixed-name unlinkat checks identity separately from unlinking, leaving a checkout-local non-directory replacement window within the held checkout.
        native.unlink(claudeFd, CLAUDE_SKILLS_NAME, "file");
        held.changed = true;
        native.sync(claudeFd);
        expectAbsent(native, claudeFd, CLAUDE_SKILLS_NAME);
        return absent;
      };
    });
  });

  const removeSetupDirectory = Effect.fn("SkillMutationTree.removeSetupDirectory")(function* (
    proof: ProvedSetupParents,
    target: SetupDirectoryTarget,
    expected: SkillTreeIdentity,
  ) {
    return yield* run((held) => {
      const root = holdBoundary(held, proof.boundary);
      const device = proof.boundary.identity.dev;
      let parent = root;
      let name: string;
      if (target === "agents-skills") {
        if (proof.parents[0] === null) {
          conflict();
        }
        parent = holdDirectory(held, root, setupNames[0], proof.parents[0].identity, device);
        name = setupNames[1];
      } else {
        name = target === "agents" ? setupNames[0] : CLAUDE_DIRECTORY_NAME;
      }
      return () => {
        const { native } = held;
        if (parent !== root) {
          rejectRepository(native, parent);
        }
        if (expected.dev !== device) {
          conflict();
        }
        const observed = native.statAt(parent, name);
        if (observed?.kind !== "directory" || !sameIdentity(observed, expected)) {
          conflict();
        }
        {
          using scope = new DisposableStack();
          const targetFd = holdDirectory(held, parent, name, expected, device, scope);
          for (const _entryName of native.names(targetFd)) {
            conflict();
          }
        }
        const beforeUnlink = native.statAt(parent, name);
        if (beforeUnlink?.kind !== "directory" || !sameIdentity(beforeUnlink, expected)) {
          conflict();
        }
        // Fixed-name unlinkat(AT_REMOVEDIR) checks identity separately from unlinking, leaving a checkout-local empty-directory replacement window while the kernel preserves non-empty directories.
        native.unlink(parent, name, "directory");
        held.changed = true;
        native.sync(parent);
        expectAbsent(native, parent, name);
        return absent;
      };
    });
  });

  const observeSetup = Effect.fn("SkillMutationTree.observeSetup")(function* (
    proof: ProvedSetupParents,
    options?: { readonly includeClaude?: boolean },
  ) {
    return yield* atBoundary(proof, (held, root) => {
      const { native } = held;
      const device = proof.boundary.identity.dev;
      const neutral = inspectSetupParentAndChild<SetupDirectoryObservation>(
        native,
        root,
        setupNames[0],
        setupNames[1],
        device,
        (agentsFd) => inspectSetupLeafDirectory(native, agentsFd, setupNames[1], device),
        absent,
      );
      let claude: SetupDirectoryObservation = absent;
      let claudeSkills: SetupAliasObservation = absent;
      if (options?.includeClaude) {
        const inspectedClaude = inspectSetupParentAndChild<SetupAliasObservation>(
          native,
          root,
          CLAUDE_DIRECTORY_NAME,
          CLAUDE_SKILLS_NAME,
          device,
          (claudeFd) => {
            const entry = readEntry(native, claudeFd, CLAUDE_SKILLS_NAME);
            if (entry.kind !== "absent" && entry.identity.dev !== device) {
              return { kind: "unexpected", entryKind: "cross-device" };
            }
            return entry.kind === "absent"
              ? entry
              : { ...entry, identity: setupIdentity(entry.identity) };
          },
          absent,
        );
        claude = inspectedClaude.parent;
        claudeSkills = inspectedClaude.child;
      }
      return {
        boundary: setupIdentity(proof.boundary.identity),
        agents: neutral.parent,
        agentsSkills: neutral.child,
        claude,
        claudeSkills,
      } satisfies SetupObservation;
    });
  });

  const placeLink = Effect.fn("SkillMutationTree.placeLink")(function* (
    proof: ProvedTarget,
    expected: Absent,
    materialized: string,
  ) {
    return yield* atRoot(proof, (held, _root, parent) => {
      const { native } = held;
      if (!sameEntry(readTarget(native, parent, proof), expected) || !materialized.startsWith("/"))
        conflict();
      native.symlink(materialized, parent, proof.leaf);
      held.changed = true;
      const created = readLink(native, parent, proof.leaf, materialized);
      native.sync(parent);
      const after = readLink(native, parent, proof.leaf, materialized);
      if (!sameEntry(created, after)) conflict();
      return after;
    });
  });

  const replaceLink = Effect.fn("SkillMutationTree.replaceLink")(function* (
    proof: ProvedTarget,
    expected: Link,
    materialized: string,
    operationId: SkillOperationId,
  ) {
    return yield* atRoot(proof, (held, _root, parent) => {
      const { native } = held;
      const leaf = proof.leaf;
      const temporary = slotName("swap", operationId);
      if (
        expected.kind !== "link" ||
        !sameEntry(readTarget(native, parent, proof), expected) ||
        !materialized.startsWith("/")
      )
        conflict();
      native.symlink(materialized, parent, temporary);
      held.changed = true;
      const newLink = readLink(native, parent, temporary, materialized);
      const clearTemporary = () => {
        if (!sameEntry(readEntry(native, parent, temporary), newLink)) conflict();
        native.unlink(parent, temporary, "file");
        native.sync(parent);
        expectAbsent(native, parent, temporary);
      };
      try {
        native.rename(parent, temporary, parent, leaf, "exchange");
      } catch (error) {
        clearTemporary();
        held.changed = false;
        if (isSkillTreeNativeError(error) && error.code === "EINVAL") {
          throw new SkillTreeNativeError({
            call: error.call,
            code: error.code,
            reason: "unsupported",
          });
        }
        throw error;
      }
      if (!sameEntry(readEntry(native, parent, leaf), newLink)) conflict();
      const displaced = native.statAt(parent, temporary);
      if (displaced === null) conflict();
      let matches = false;
      if (
        displaced.kind === "link" &&
        displaced.nlink === 1 &&
        sameIdentity(displaced, expected.identity)
      ) {
        try {
          matches = native.readlink(parent, temporary) === expected.target;
        } catch (error) {
          if (!isSkillTreeNativeError(error) || error.reason !== "invalid-name") throw error;
        }
      }
      if (!sameStat(displaced, native.statAt(parent, temporary))) conflict();
      if (!matches) {
        native.rename(parent, temporary, parent, leaf, "exchange");
        const restored = () => {
          const stat = native.statAt(parent, leaf);
          return stat !== null && stat.kind === displaced.kind && sameIdentity(stat, displaced);
        };
        if (!restored()) conflict();
        clearTemporary();
        if (!restored()) conflict();
        held.changed = false;
        conflict();
      }
      native.unlink(parent, temporary, "file");
      native.sync(parent);
      expectAbsent(native, parent, temporary);
      const after = readLink(native, parent, leaf, materialized);
      if (!sameEntry(after, newLink)) conflict();
      return after;
    });
  });

  const removeLink = Effect.fn("SkillMutationTree.removeLink")(function* (
    proof: ProvedTarget,
    expected: Link,
  ) {
    return yield* atRoot(proof, (held, _root, parent) => {
      const { native } = held;
      if (expected.kind !== "link" || !sameEntry(readTarget(native, parent, proof), expected))
        conflict();
      native.unlink(parent, proof.leaf, "file");
      held.changed = true;
      native.sync(parent);
      expectAbsent(native, parent, proof.leaf);
      return absent;
    });
  });

  const observeLink = Effect.fn("SkillMutationTree.observeLink")(function* (
    proof: ProvedTarget,
    slot?: SwapSlot,
  ) {
    return yield* atRoot(proof, ({ native }, _root, parent): LinkObservation => {
      const leaf = slot === undefined ? proof.leaf : slotName("swap", slot.operationId);
      const stat = native.statAt(parent, leaf);
      if (stat === null) return absent;
      const identity = pickSkillTreeIdentity(stat);
      if (stat.kind !== "link") return { kind: stat.kind, identity };
      if (stat.nlink !== 1) return { kind: "other" };
      let target: string;
      try {
        target = native.readlink(parent, leaf);
      } catch (error) {
        if (
          (isSkillTreeNativeError(error) && error.reason === "invalid-name") ||
          !sameStat(stat, native.statAt(parent, leaf))
        ) {
          return { kind: "other" };
        }
        throw error;
      }
      if (!sameStat(stat, native.statAt(parent, leaf))) return { kind: "other" };
      return { kind: "link", identity, target };
    });
  });

  const observe = Effect.fn("SkillMutationTree.observe")(function* (...[proof, slot]: ObserveArgs) {
    const observeSlot = ({ native }: Held, dir: number, target: Slot) => {
      const name = slotName(target.kind, target.operationId);
      const entry = readEntry(native, dir, name);
      return entry.kind === "directory"
        ? observeSkillTree(native, dir, name, proof.boundary.identity.dev)
        : entry;
    };
    if (slot !== undefined && slot.kind !== "swap") {
      return yield* atBoundary(proof, (held, root) => observeSlot(held, root, slot));
    }
    if (!("rootKind" in proof)) return yield* new SkillMutationTreeError({ reason: "conflict" });
    return yield* atRoot(proof, (held, _root, parent) => {
      if (slot !== undefined) return observeSlot(held, parent, slot);
      const entry = readTarget(held.native, parent, proof);
      return entry.kind === "directory" ? readTree(held.native, parent, proof) : entry;
    });
  });

  const captureTree = Effect.fn("SkillMutationTree.captureTree")(function* (
    proof: ProvedTarget,
    options?: {
      readonly expected?: TreePreimage;
      readonly maxArchiveBytes?: number;
    },
  ) {
    return yield* atRoot(proof, (held, _root, parent) => {
      const { native } = held;
      const entry = readTarget(native, parent, proof);
      if (entry.kind !== "directory") {
        conflict();
      }
      const expectedRoot = options?.expected?.identity ?? entry.identity;
      if (!sameIdentity(expectedRoot, entry.identity)) {
        conflict();
      }
      const captured = captureSkillTree(native, parent, proof.leaf, entry.identity.dev, {
        expectedRoot,
        ...(options?.maxArchiveBytes === undefined
          ? {}
          : { maxArchiveBytes: options.maxArchiveBytes }),
      });
      if (captured.kind !== "captured") {
        return captured;
      }
      if (!sameIdentity(captured.image.identity, entry.identity)) {
        conflict();
      }
      const definition = proof.sourceDefinition;
      if (
        definition !== null &&
        !captured.image.entries.some(
          (item) =>
            item.kind === "file" &&
            item.path === definition.name &&
            sameIdentity(item, definition.identity),
        )
      ) {
        conflict();
      }
      if (options?.expected !== undefined) {
        expectTree(captured.image, options.expected);
      }
      return captured;
    });
  });

  const hasFoldedLeafCollision = (
    native: SkillTreeNative,
    parent: number,
    leaf: string,
  ): boolean => {
    const key = skillLeafKey(leaf);
    for (const name of native.names(parent)) {
      if (skillLeafKey(name) === key) {
        return true;
      }
    }
    return false;
  };

  const publishCopy = Effect.fn("SkillMutationTree.publishCopy")(function* (
    proof: ProvedTarget,
    expected: Absent,
    operationId: SkillOperationId,
    plan: CopyPlan,
  ) {
    return yield* atRoot(proof, (held, root, parent) => {
      const { native } = held;
      const staging = slotName("stage", operationId);
      const device = proof.boundary.identity.dev;
      if (
        !sameEntry(readTarget(native, parent, proof), expected) ||
        hasFoldedLeafCollision(native, parent, proof.leaf)
      )
        conflict();
      const copy = prepareCopy(plan);
      const mask = resolveCopyMask(configuredMask ?? readCopyMask());
      const stage = newDirectory(held, root, staging, device);
      writeCopy(held, stage.fd, copy.root, device, mask);
      const staged = observeSkillTree(native, root, staging, device, undefined, stage.identity);
      if (
        staged.descriptorDigest !== plan.descriptorDigest ||
        staged.entries.length !== copy.count ||
        (staged.entries[0]!.mode & ~0o2000) !== 0o700 ||
        staged.entries
          .slice(1)
          .some(
            (item) =>
              (item.mode & ~0o2000) !==
              ((item.kind === "directory" || (item.mode & 0o111) !== 0 ? 0o777 : 0o666) & ~mask),
          )
      )
        conflict();
      native.sync(root);
      const finalMode = (staged.entries[0]!.mode & 0o2000) | (0o777 & ~mask);
      const expectedTree = {
        identity: staged.identity,
        digest: digestSkillTreeEntries(staged.entries, finalMode),
      };
      native.chmod(stage.fd, finalMode);
      native.sync(stage.fd);
      if (hasFoldedLeafCollision(native, parent, proof.leaf)) conflict();
      const namedStage = native.statAt(root, staging);
      if (
        namedStage?.kind !== "directory" ||
        !sameIdentity(namedStage, stage.identity) ||
        namedStage.mode !== finalMode
      )
        conflict();
      native.rename(root, staging, parent, proof.leaf, "exclusive");
      native.sync(parent);
      native.sync(root);
      expectAbsent(native, root, staging);
      return expectTree(observeSkillTree(native, parent, proof.leaf, device), expectedTree);
    });
  });

  const publishArchive = Effect.fn("SkillMutationTree.publishArchive")(function* (
    proof: ProvedTarget,
    expected: Absent,
    operationId: SkillOperationId,
    archiveBytes: Uint8Array,
  ) {
    return yield* atRoot(proof, (held, root, parent) => {
      const { native } = held;
      const staging = slotName("stage", operationId);
      const device = proof.boundary.identity.dev;
      if (
        !sameEntry(readTarget(native, parent, proof), expected) ||
        hasFoldedLeafCollision(native, parent, proof.leaf)
      ) {
        conflict();
      }
      const decoded = decodeSkillTreeArchive(archiveBytes);
      if (!decoded.ok) {
        conflict();
      }
      const prepared = prepareArchiveTree(decoded.archive);
      const stage = newDirectory(held, root, staging, device);
      const inheritedSgidByPath = new Map<string, number>([["", stage.inheritedSgid]]);
      writeArchiveTree(held, stage.fd, prepared.root, device, "", inheritedSgidByPath);
      const staged = observeSkillTree(native, root, staging, device, undefined, stage.identity);
      verifyStagedArchive(
        staged,
        prepared.entriesByPath,
        prepared.fileDigests,
        inheritedSgidByPath,
      );
      native.sync(root);
      const finalMode = stage.inheritedSgid | (prepared.rootMode & 0o777);
      const expectedTree = {
        identity: staged.identity,
        digest: digestSkillTreeEntries(staged.entries, finalMode),
      };
      native.chmod(stage.fd, finalMode);
      native.sync(stage.fd);
      if (hasFoldedLeafCollision(native, parent, proof.leaf)) {
        conflict();
      }
      const namedStage = native.statAt(root, staging);
      if (
        namedStage?.kind !== "directory" ||
        !sameIdentity(namedStage, stage.identity) ||
        namedStage.mode !== finalMode
      ) {
        conflict();
      }
      native.rename(root, staging, parent, proof.leaf, "exclusive");
      native.sync(parent);
      native.sync(root);
      expectAbsent(native, root, staging);
      return expectTree(observeSkillTree(native, parent, proof.leaf, device), expectedTree);
    });
  });

  const quarantine = Effect.fn("SkillMutationTree.quarantine")(function* (
    proof: ProvedTarget,
    expected: TreePreimage,
    operationId: SkillOperationId,
  ) {
    return yield* atRoot(proof, (held, root, parent) => {
      const { native } = held;
      const slot = slotName("quarantine", operationId);
      const device = proof.boundary.identity.dev;
      expectAbsent(native, root, slot);
      expectTree(readTree(native, parent, proof, true), expected);
      native.rename(parent, proof.leaf, root, slot, "exclusive");
      held.changed = true;
      native.sync(root);
      native.sync(parent);
      expectAbsent(native, parent, proof.leaf);
      return expectTree(observeSkillTree(native, root, slot, device), expected);
    });
  });

  const restore = Effect.fn("SkillMutationTree.restore")(function* (
    proof: ProvedTarget,
    expected: Absent,
    operationId: SkillOperationId,
    quarantined: TreePreimage,
  ) {
    return yield* atRoot(proof, (held, root, parent) => {
      const { native } = held;
      const slot = slotName("quarantine", operationId);
      const device = proof.boundary.identity.dev;
      if (!sameEntry(readTarget(native, parent, proof), expected)) conflict();
      expectTree(observeSkillTree(native, root, slot, device, native.sync), quarantined);
      native.rename(root, slot, parent, proof.leaf, "exclusive");
      held.changed = true;
      native.sync(parent);
      native.sync(root);
      expectAbsent(native, root, slot);
      return expectTree(observeSkillTree(native, parent, proof.leaf, device), quarantined);
    });
  });

  const discard = Effect.fn("SkillMutationTree.discard")(function* (
    proof: ProvedTarget | ProvedSetupParents,
    expected: TreePreimage,
    operationId: SkillOperationId,
  ) {
    return yield* atBoundary(proof, (held, root) => {
      const slot = slotName("quarantine", operationId);
      try {
        const tree = expectTree(
          observeSkillTree(held.native, root, slot, proof.boundary.identity.dev),
          expected,
        );
        return discardTree(held, root, slot, tree);
      } catch (error) {
        throw failure(error, true);
      }
    });
  });

  const listLeftovers = Effect.fn("SkillMutationTree.listLeftovers")(function* (
    proof: ProvedTarget | ProvedSetupParents,
  ) {
    return yield* atRoot(proof, ({ native }, root, parent) => {
      const slots: Slot[] = [];
      function collect(fd: number, swap: boolean) {
        for (const name of native.names(fd, { asciiOnly: true })) {
          const [, kind, operationId] = slotNamePattern.exec(name) ?? [];
          if (kind !== "stage" && kind !== "quarantine" && kind !== "swap") continue;
          if ((kind === "swap") === swap && isOperationId(operationId)) {
            slots.push({ kind, operationId });
          }
        }
      }
      collect(root, false);
      if (parent !== root && proof.parents.at(-1) !== null) collect(parent, true);
      return slots.toSorted((a, b) =>
        slotName(a.kind, a.operationId).localeCompare(slotName(b.kind, b.operationId)),
      );
    });
  });

  return SkillMutationTree.of({
    observeParkParent,
    observeParkEndpoints,
    createParkParent,
    moveParkTree,
    createSetupParent,
    createSetupClaudeParent,
    createSetupClaudeAlias,
    removeSetupClaudeAlias,
    removeSetupDirectory,
    observeSetup,
    placeLink,
    replaceLink,
    removeLink,
    observeLink,
    observe,
    captureTree,
    publishCopy,
    publishArchive,
    quarantine,
    restore,
    discard,
    listLeftovers,
  });
});

/** @public Consumed by S2-C when the operation handlers land. */
export const layer = Layer.effect(SkillMutationTree, make);
