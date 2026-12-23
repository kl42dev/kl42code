// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous SHA-256 identity hashing and random snapshot IDs.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Bounded streaming opendir traversal for supplemental skill roots.
import * as NodeFSP from "node:fs/promises";

import {
  ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES,
  ActivePromptSkillName,
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentAuthorizationError,
  SKILL_INVENTORY_ORIGINS,
  SKILL_INVENTORY_PROVENANCES,
  SKILL_INVENTORY_STATES,
  SkillInventoryError,
  activePromptCatalogCopyScope,
  activePromptCatalogDeliveryOrder,
  activePromptLexicalCopyId,
  activePromptSkillKey,
  activePromptSkillsByName,
  authScopeRequiredResponse,
  isActivePromptProjectScope,
  isProviderSkillListPending,
  isProviderWorkspaceSnapshotCurrent,
  mergeActivePromptCatalog,
  type ActivePromptCatalogInstanceList,
  type ActivePromptCatalogListedSkill,
  type AuthEnvironmentScope,
  type AuthSessionId,
  type EnvironmentId,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type SKILL_INVENTORY_DELIVERY_CHANNELS,
  type ServerProvider,
  type ServerProviderSkill,
  type SkillCursor,
  type SkillInventoryInput,
  type SkillInventoryCopyLineage,
  type SkillInventoryInstanceStatus,
  type SkillInventoryObservation,
  type SkillInventoryPage,
  type SkillInventoryPlacementSummary,
  type SkillInventoryRow,
  type SkillInventoryTarget,
  type SkillReadFileInput,
  type SkillReadFileResult,
  type SkillRowId,
  type SkillS0EditContext,
  type SkillSnapshotId,
} from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ByteSize from "effect/ByteSize";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { openMediaFile, statMediaFile, type MediaFileIdentity } from "../assets/MediaFile.ts";
import { makeServerInternalPathGuard } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { isScratchFolderRoot } from "../project/scratchFolderRoot.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  SkillPlacementChanges,
  type SkillPlacementChange,
} from "../skills/SkillPlacementChanges.ts";
import { matchesSerializedSkillIdentity } from "../skills/skillCheckoutWitness.ts";
import { readCopyLineageHint } from "../skills/skillCopyProvenance.ts";
import {
  skillLogicalRootKey,
  skillPhysicalRootKey,
  skillProjectCheckoutKey,
} from "../skills/skillOperationClaims.ts";
import type { SkillInventoryPrivateBinding } from "../skills/SkillOperationReviews.ts";
import * as PlacementStore from "../skills/SkillPlacementStore.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { isWithinExactRoot, isWithinResolvedRoot } from "../workspace/resolvedPaths.ts";
import {
  SKILL_TRACKED_FOLDERS_MAX,
  makeResolveSkillCheckoutEvidence,
  makeResolveSkillTrackedFolders,
  resolvePathBounded,
  resolveSkillPathAncestry,
  type BoundedPathResolution,
  type ResolvedSkillCheckout,
} from "../workspace/SkillCheckoutTarget.ts";
import { TaskFolderStore } from "../workspace/TaskFolderStore.ts";
import * as ActivePrompts from "./ActivePrompts.ts";
import { claudeProtectedSkillRoots, parseSkillFrontmatter } from "./Drivers/ClaudeSkills.ts";
import { ProviderInstanceRegistry } from "./ProviderInstanceRegistry.ts";
import { ProviderRegistry, workspaceSnapshotScanDirectory } from "./ProviderRegistry.ts";

export const SKILL_INVENTORY_MAX_RUNNING_JOBS = 4;
export const SKILL_INVENTORY_MAX_QUEUED_JOBS = 16;
export const SKILL_INVENTORY_WAIT_MS = 4_000;
export const SKILL_INVENTORY_CACHE_MAX_ENTRIES = 16;
export const SKILL_INVENTORY_CACHE_TTL_MS = 60_000;
export const SKILL_INVENTORY_MAX_DIR_ENTRIES = 4_096;
export const SKILL_INVENTORY_MAX_INSTANCES = 64;
export const SKILL_INVENTORY_MAX_ALIASES_PER_ROW = 16;
export const SKILL_INVENTORY_MAX_OBSERVATIONS_PER_ROW = 8;
export const SKILL_INVENTORY_MAX_PAGE_REPLY_BYTES = 250 * 1024;

const MAX_ROOTS = 64;
const MAX_PROTECTED_ROOTS = MAX_ROOTS * 4;
const MAX_SCAN_DEPTH = 4;
const MAX_HELD_OBSERVATIONS = 4_096;
const MAX_PREFIX_BYTES = 8 * 1024;
const MAX_AGGREGATE_READ_BYTES = 8 * 1024 * 1024;
const MAX_ROWS_PER_SNAPSHOT = 1_024;
const MAX_RETAINED_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const MAX_RETAINED_PATH_BYTES = 4_096;
const DEFAULT_PAGE_LIMIT = 100;
const MAX_PAGE_LIMIT = 250;
const MAX_NON_ROW_PLACEMENTS = 64;
const MAX_PRIVATE_GENERATIONS_PER_SESSION = 4;
const MAX_TOTAL_HANDLES = 64;

type SkillProvenance = (typeof SKILL_INVENTORY_PROVENANCES)[number];
type SkillOrigin = (typeof SKILL_INVENTORY_ORIGINS)[number];
type SkillDeliveryChannel = (typeof SKILL_INVENTORY_DELIVERY_CHANNELS)[number];
type SkillGrantTier = "narrow" | "enriched";
type AliasFailStatus = "missing" | "forbidden" | "unreadable" | "changed";
type FileStatId = { readonly dev: FileSystem.File.Info["dev"]; readonly ino: bigint | undefined };

// Ranks < 10 are protected provenances; >= 10 are workspace/user/neutral.
const PROVENANCE_RANK: Readonly<Record<SkillProvenance, number>> = {
  "built-in": 0,
  admin: 1,
  managed: 2,
  plugin: 3,
  "account-synced": 4,
  trash: 5,
  workspace: 10,
  user: 11,
  neutral: 12,
};
const SCOPE_PROVENANCE: Readonly<Record<string, SkillProvenance>> = {
  system: "built-in",
  bundled: "built-in",
  admin: "admin",
  managed: "managed",
  plugin: "plugin",
  "account-synced": "account-synced",
  trash: "trash",
  repo: "workspace",
  repository: "workspace",
  project: "workspace",
  workspace: "workspace",
  local: "workspace",
  user: "user",
  personal: "user",
  global: "user",
};
const ALIAS_STATUS_RANK: Readonly<Record<AliasFailStatus, number>> = {
  changed: 4,
  forbidden: 3,
  missing: 2,
  unreadable: 1,
};
const PULL_ONLY_DRIVERS = new Set<string>(["omp", "pi"]);
const STORAGE_ONLY_DRIVERS = new Set<string>(["piDurable"]);
const CLAUDE_FAMILY_DRIVERS = new Set<string>(["claudeAgent", "omlx"]);
const DECODE_S0_SKILL_NAME = Schema.decodeUnknownOption(ActivePromptSkillName);
const TEMPLATE_SNAPSHOT_ID = "0".repeat(32) as SkillSnapshotId;

interface SkillInventoryRequestContext {
  readonly sessionId: AuthSessionId;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}

export class SkillInventory extends Context.Service<
  SkillInventory,
  {
    readonly listInventory: (
      input: SkillInventoryInput,
      context: SkillInventoryRequestContext,
    ) => Effect.Effect<SkillInventoryPage, SkillInventoryError | EnvironmentAuthorizationError>;
    readonly readFile: (
      input: SkillReadFileInput,
      context: SkillInventoryRequestContext,
    ) => Effect.Effect<SkillReadFileResult, SkillInventoryError | EnvironmentAuthorizationError>;
    readonly releaseSession: (
      sessionId: AuthSessionId,
      binding?: SkillInventoryPrivateBinding,
    ) => Effect.Effect<void>;
  }
>()("t3/provider/SkillInventory") {}

const mutationBinding = Symbol("SkillInventory.mutationBinding");
type MutationRef = {
  readonly snapshotId: SkillSnapshotId;
  readonly copyId: SkillRowId;
  readonly aliasId: SkillRowId;
};

class SkillMutationBindingError extends Schema.TaggedError<
  SkillMutationBindingError,
  { readonly brand: unique symbol }
>()("SkillMutationBindingError", {
  reason: Schema.Literals([
    "scope-required",
    "snapshot-expired",
    "snapshot-mismatch",
    "lexical-evidence",
    "missing-evidence",
    "truncated-evidence",
    "unknown-tag",
    "ambiguous-copy",
    "checkout-fallback",
    "protected",
  ]),
}) {}

type ResolvedTarget =
  | {
      readonly kind: "environment";
      readonly target: SkillInventoryTarget;
      readonly logicalKey: string;
      readonly checkoutBinding: string;
    }
  | {
      readonly kind: "checkout";
      readonly target: SkillInventoryTarget;
      readonly logicalKey: string;
      readonly checkoutBinding: string;
      readonly projectId: ProjectId;
      readonly workspaceRoot: string;
      readonly worktreePath: string | null;
      readonly trackedFolders: ReadonlyArray<{ readonly path: string }>;
    };
type PrivateAlias = {
  readonly aliasId: SkillRowId;
  readonly rootId: SkillRowId;
  readonly lexicalPath: string;
  ancestry: string | null;
  readonly approvedRootPath: string | null;
  readonly approvedBoundaryPath: string | null;
};
type PrivateWinner = {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly skillName: string;
  readonly lexicalFilePath: string;
  readonly editCwd: string | null;
};
type PrivateDescriptor = {
  readonly canonicalPath: string;
  readonly stat: FileStatId;
  readonly aliases: ReadonlyArray<PrivateAlias>;
  readonly eligibleWinners: ReadonlyArray<PrivateWinner>;
};
type EnrichedCandidate = {
  readonly copyId: SkillRowId;
  readonly identityMode: "canonical" | "lexical";
  readonly provenance: SkillProvenance;
  readonly protectedByServerState: boolean;
  readonly canonicalPath: string | null;
  readonly stat: FileStatId | null;
  readonly alias: PrivateAlias | null;
  readonly lexicalFilePath: string;
  readonly editCwd: string | null | undefined;
  readonly truncated: boolean;
};
type VerifiedCheckout = {
  readonly resolved: ResolvedSkillCheckout;
  readonly cwd: string;
  readonly identity: FileStatId;
  readonly registration?: {
    readonly projectId: ProjectId;
    readonly path: string;
    readonly stat: FileStatId;
  };
};
type PlacementTarget = {
  readonly scope: "environment" | "registered" | "worktree";
  readonly projectId: ProjectId | null;
  readonly checkoutKey: string;
  readonly cwd: string;
  readonly identity: { readonly dev: bigint; readonly ino: bigint };
};
type PlacementFields = Required<Pick<SkillInventoryPage, "placements" | "placementsTruncated">>;
type CopyLineageHint = NonNullable<ReturnType<typeof readCopyLineageHint>>;
type PlacementObservation = SkillInventoryPlacementSummary["observation"];
type SnapshotPayload = {
  readonly checkout: SkillInventoryPage["checkout"];
  readonly coverage: SkillInventoryPage["coverage"];
  readonly instances: ReadonlyArray<SkillInventoryInstanceStatus>;
  readonly instancesTruncated: boolean;
  readonly rows: ReadonlyArray<SkillInventoryRow>;
  readonly rowJsonBytes: ReadonlyArray<number>;
  readonly spareBytes: number;
  readonly envelopeBaseBytes: number;
  readonly descriptors: ReadonlyMap<SkillRowId, PrivateDescriptor> | null;
  readonly verifiedCheckout: VerifiedCheckout | null;
  readonly placementInventory?: {
    readonly target: PlacementTarget;
    readonly fields: PlacementFields;
    readonly envelopeBytes: number;
  };
};
type GenerationEntry = {
  readonly generationId: string;
  canonicalKey: string | null;
  readonly ownerSessionId: AuthSessionId | null;
  sessions: Set<AuthSessionId>;
  readonly expiresAt: number;
  readonly payload: SnapshotPayload;
  readonly subject: InventorySubject | null;
};
type SessionHandle = {
  readonly generationId: string;
  readonly environmentId: EnvironmentId;
  readonly sessionId: AuthSessionId;
  readonly logicalTargetKey: string;
  readonly checkoutBinding: string;
  readonly grantTier: SkillGrantTier;
  readonly includePlacements: boolean;
  retainedBy?: SkillInventoryPrivateBinding;
};
type RowDraft = {
  readonly copyId: SkillRowId;
  readonly identityMode: "canonical" | "lexical";
  readonly kind: "file" | "virtual";
  origin: SkillOrigin;
  provenance: SkillProvenance;
  protectedByServerState: boolean;
  name: string;
  description: string | undefined;
  readonly canonicalPath: string | null;
  readonly stat: FileStatId | null;
  readonly aliasesByKey: Map<string, PrivateAlias>;
  readonly observations: Array<SkillInventoryObservation>;
  observationsTruncated: boolean;
  readonly eligibleWinners: Array<PrivateWinner>;
};
type ProviderListing = {
  readonly provider: ServerProvider;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
  readonly source:
    | { readonly kind: "machine"; readonly s0WinnerPaths: ReadonlyMap<string, string> }
    | {
        readonly kind: "workspace-snapshot";
        readonly cwd: string;
        readonly scanDirectory: string;
        readonly currentScan: boolean;
      };
};
type RankedSkill = ActivePromptCatalogListedSkill & { readonly copyId: SkillRowId };
type InventorySubject = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  logicalRootKey: string | null;
  homeRevision: number | null;
};
type ActiveJob = {
  readonly key: string;
  readonly deferred: Deferred.Deferred<GenerationEntry, SkillInventoryError>;
  readonly runJob: (
    subject: InventorySubject,
  ) => Effect.Effect<SnapshotPayload, SkillInventoryError>;
  readonly subject: InventorySubject;
  readonly sessions: Set<AuthSessionId>;
  waiters: number;
  invalidated: boolean;
  state: "queued" | "running" | "done";
};

const compareAscii = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const utf8Len = (v: string | null | undefined) => (v ? Buffer.byteLength(v, "utf8") : 0);
const jsonByteLength = (v: unknown) => utf8Len(JSON.stringify(v));
const placementStatusBytes = jsonByteLength({ placements: [], placementsTruncated: false }) - 1;
const hashId = (...parts: ReadonlyArray<string>) =>
  NodeCrypto.createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32) as SkillRowId;
const newOpaqueId = () => NodeCrypto.randomBytes(16).toString("hex") as SkillSnapshotId;
const pathWithinByteCap = (v: string) => utf8Len(v) <= MAX_RETAINED_PATH_BYTES;
const isAbsoluteLocalSkillPath = (v: string) => /^(?:\/|[A-Za-z]:[\\/]|\\\\)/u.test(v);
const strongerProvenance = (a: SkillProvenance, b: SkillProvenance) =>
  PROVENANCE_RANK[a] <= PROVENANCE_RANK[b] ? a : b;
const deliveryChannelsForDriver = (d: ProviderDriverKind): ReadonlyArray<SkillDeliveryChannel> =>
  STORAGE_ONLY_DRIVERS.has(d)
    ? []
    : PULL_ONLY_DRIVERS.has(d)
      ? ["native", "pull"]
      : ["native", "push"];
const fsFailureStatus = (tag: string): "missing" | "forbidden" | "unreadable" =>
  tag === "NotFound" ? "missing" : tag === "PermissionDenied" ? "forbidden" : "unreadable";
const sameIdentity = (a: FileStatId, b: FileStatId) => a.dev === b.dev && a.ino === b.ino;
const homeSkillsRootKey = skillLogicalRootKey({
  scope: "environment",
  projectId: null,
  checkoutKey: null,
  rootFamily: "neutral",
});
const changesHomeSkills = (change: Extract<SkillPlacementChange, { kind: "operation" }>) =>
  change.projectId === null && change.logicalRootKeys.includes(homeSkillsRootKey);
function subjectMatchesPlacementChange(subject: InventorySubject, change: SkillPlacementChange) {
  if (change.kind === "project-retired") return subject.projectId === change.projectId;
  if (change.environmentId !== subject.environmentId) return false;
  if (change.projectId === null) return subject.homeRevision !== null && changesHomeSkills(change);
  return (
    subject.projectId === change.projectId &&
    subject.logicalRootKey !== null &&
    change.logicalRootKeys.includes(subject.logicalRootKey)
  );
}
const sameFileIdentity = (a: FileStatId, b: FileSystem.File.Info) =>
  b.type === "File" && sameIdentity(a, { dev: b.dev, ino: Option.getOrUndefined(b.ino) });
const toResolvedRoot = (r: BoundedPathResolution) =>
  r.status === "found"
    ? { path: r.canonicalPath, missing: 0 }
    : r.status === "not-found"
      ? { path: r.canonicalLocation, missing: 1 }
      : null;
const encodeCursor = (snapshotId: SkillSnapshotId, offset: number) =>
  Buffer.from(JSON.stringify([1, snapshotId, offset]), "utf8").toString("base64url") as SkillCursor;
const missingScopeError = (scope: AuthEnvironmentScope) =>
  new EnvironmentAuthorizationError({
    message: `The authenticated token is missing required scope: ${scope}.`,
    ...authScopeRequiredResponse(scope),
  });
const lexicalCandidate = (
  copyId: SkillRowId,
  provenance: SkillProvenance,
  lexicalFilePath: string,
  truncated = false,
): EnrichedCandidate => ({
  copyId,
  identityMode: "lexical",
  provenance,
  protectedByServerState: false,
  canonicalPath: null,
  stat: null,
  alias: null,
  lexicalFilePath,
  editCwd: undefined,
  truncated,
});

function decodeCursor(cursor: string) {
  if (!/^[A-Za-z0-9_-]{1,512}$/u.test(cursor)) return null;
  try {
    const json = Buffer.from(cursor, "base64url").toString("utf8");
    if (Buffer.from(json, "utf8").toString("base64url") !== cursor) return null;
    const p: unknown = JSON.parse(json);
    if (!Array.isArray(p) || p.length !== 3) return null;
    const [v, id, offset] = p;
    if (
      v !== 1 ||
      typeof id !== "string" ||
      !/^[a-f0-9]{32}$/u.test(id) ||
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    ) {
      return null;
    }
    return { snapshotId: id as SkillSnapshotId, offset };
  } catch {
    return null;
  }
}

function truncateLabel(value: string, maxUnits = 256): string | undefined {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length <= maxUnits) return trimmed || undefined;
  const last = trimmed.charCodeAt(maxUnits - 1);
  return (
    trimmed.slice(0, last >= 0xd800 && last <= 0xdbff ? maxUnits - 1 : maxUnits).trimEnd() ||
    undefined
  );
}

function normalizePinKey(nativeName: string): string | null {
  const valid = DECODE_S0_SKILL_NAME(nativeName);
  if (Option.isNone(valid)) return null;
  const key = activePromptSkillKey(valid.value);
  return key.length >= 1 && key.length <= 256 ? key : null;
}

// Stream mode drops a valid incomplete trailing UTF-8 sequence when truncated while rejecting real UTF-8 errors.
function decodePreviewBytes(bytes: Uint8Array, truncated: boolean) {
  try {
    return {
      content: new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }).decode(bytes, {
        stream: truncated,
      }),
      validUtf8: true,
    };
  } catch {
    return {
      content: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes, { stream: truncated }),
      validUtf8: false,
    };
  }
}

function provenanceFromHeldSkill(
  skill: ServerProviderSkill,
  cwd: string | null,
  homeDir: string | undefined,
  path: Path.Path,
): SkillProvenance {
  if (skill.managed === "builtIn") return "built-in";
  if (skill.managed === "plugin") return "plugin";
  const byScope = SCOPE_PROVENANCE[skill.scope?.trim().toLowerCase() ?? ""];
  if (byScope !== undefined) return byScope;
  if (isAbsoluteLocalSkillPath(skill.path)) {
    const resolved = path.resolve(skill.path);
    if (cwd !== null && isWithinRoot(path, resolved, cwd)) return "workspace";
    if (homeDir !== undefined) {
      if (isWithinRoot(path, resolved, path.join(homeDir, ".agents", "skills"))) return "neutral";
      if (isWithinRoot(path, resolved, homeDir)) return "user";
    }
  }
  const s = activePromptCatalogCopyScope(skill, cwd);
  return s === "project"
    ? "workspace"
    : s === "system"
      ? "built-in"
      : s === "personal"
        ? "user"
        : "neutral";
}

function classifyManagedRootPath(
  path: Path.Path,
  directory: string,
  kind: "plugin" | "builtIn",
  driver: ProviderDriverKind,
): SkillProvenance {
  const norm = path.resolve(directory).replaceAll("\\", "/").toLowerCase();
  if (norm.endsWith("/plugins/synced") || norm.endsWith("/skills/synced")) return "account-synced";
  if (norm.endsWith("/skills/.trash")) return "trash";
  return kind === "plugin" ? "plugin" : CLAUDE_FAMILY_DRIVERS.has(driver) ? "managed" : "built-in";
}

function estimateDescriptorBytes(d: PrivateDescriptor | null): number {
  if (d === null) return 0;
  let bytes = 96 + utf8Len(d.canonicalPath);
  for (const a of d.aliases)
    bytes +=
      64 + utf8Len(a.lexicalPath) + utf8Len(a.approvedRootPath) + utf8Len(a.approvedBoundaryPath);
  for (const w of d.eligibleWinners) {
    bytes +=
      96 +
      utf8Len(w.instanceId) +
      utf8Len(w.driver) +
      utf8Len(w.lexicalFilePath) +
      utf8Len(w.skillName) +
      utf8Len(w.editCwd);
  }
  return bytes;
}

/** O(page rows) page slicer using precomputed row JSON byte lengths without re-stringifying rows. */
function sliceInventoryPage(
  snapshotId: SkillSnapshotId,
  payload: SnapshotPayload,
  offset: number,
  limit: number,
): SkillInventoryPage {
  const placementInventory = offset === 0 ? payload.placementInventory : undefined;
  const envelopeBytes = payload.envelopeBaseBytes + (placementInventory?.envelopeBytes ?? 0);
  const maxRows = Math.min(limit, MAX_PAGE_LIMIT, payload.rows.length - offset);
  let count = 0;
  let rowsBytes = 0;
  for (let i = 0; i < maxRows; i += 1) {
    const nextBytes = rowsBytes + payload.rowJsonBytes[offset + i]! + (i === 0 ? 0 : 1);
    const nextOff = offset + i + 1;
    const cursorDelta =
      nextOff < payload.rows.length ? encodeCursor(snapshotId, nextOff).length - 2 : 0;
    if (envelopeBytes + nextBytes + cursorDelta > SKILL_INVENTORY_MAX_PAGE_REPLY_BYTES && count > 0)
      break;
    rowsBytes = nextBytes;
    count += 1;
  }
  const nextOff = offset + count;
  return {
    snapshotId,
    checkout: payload.checkout,
    coverage: payload.coverage,
    instances: payload.instances,
    instancesTruncated: payload.instancesTruncated,
    rows: count <= 0 ? [] : payload.rows.slice(offset, nextOff),
    nextCursor: nextOff < payload.rows.length ? encodeCursor(snapshotId, nextOff) : null,
    ...placementInventory?.fields,
  };
}

/** Streams at most `remainingCap` entries from `dirPath`, always charging entries read even on failure. */
const readDirNamesBounded = (dirPath: string, remainingCap: number) =>
  Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => NodeFSP.opendir(dirPath),
      catch: () => new SkillInventoryError({ reason: "io-error" }),
    }),
    (dir) =>
      Effect.promise(async () => {
        const names: Array<string> = [];
        let count = 0;
        let completed = false;
        let overflowed = false;
        try {
          for (let e = await dir.read(); e !== null; e = await dir.read()) {
            count += 1;
            if (count > remainingCap) {
              overflowed = true;
              count = remainingCap;
              names.length = 0;
              break;
            }
            names.push(e.name);
          }
          if (!overflowed) {
            names.sort(compareAscii);
            completed = true;
          }
        } catch {
          names.length = 0;
        }
        return { completed, overflowed, consumed: count, names: names as ReadonlyArray<string> };
      }),
    (dir) => Effect.promise(() => dir.close()).pipe(Effect.ignore),
  ).pipe(Effect.result);

const mediaIdentityFromFileStatId = (expected: FileStatId): MediaFileIdentity | undefined => {
  if (expected.ino === undefined || expected.ino === 0n) return undefined;
  return { device: String(expected.dev), inode: expected.ino.toString() };
};

class SkillHandleReadError extends Schema.TaggedError<
  SkillHandleReadError,
  { readonly brand: unique symbol }
>()("SkillHandleReadError", {
  filePath: Schema.String,
  cause: Schema.Defect(),
}) {}

const readMediaHandleBounded = Effect.fnUntraced(function* (
  filePath: string,
  handle: NodeFSP.FileHandle,
  toRead: number,
  onChunk?: (n: number) => void,
) {
  const buf = new Uint8Array(toRead);
  let off = 0;
  while (off < toRead) {
    const { bytesRead } = yield* Effect.tryPromise({
      try: () => handle.read(buf, off, toRead - off, off),
      catch: (cause) => new SkillHandleReadError({ filePath, cause }),
    });
    if (bytesRead <= 0) break;
    off += bytesRead;
    onChunk?.(bytesRead);
  }
  return buf.subarray(0, off);
});

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  const homeDirectory = yield* Effect.serviceOption(HostProcess.HomeDirectory);
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const taskFolderStore = yield* TaskFolderStore;
  const placementStore = Option.getOrUndefined(
    yield* Effect.serviceOption(PlacementStore.SkillPlacementStore),
  );
  const placementChanges = Option.getOrUndefined(
    yield* Effect.serviceOption(SkillPlacementChanges),
  );
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry);
  const instanceRegistry = yield* Effect.serviceOption(ProviderInstanceRegistry);
  const activePrompts = yield* ActivePrompts.ActivePrompts;
  const clock = yield* Clock.Clock;
  const serviceScope = yield* Effect.scope;

  const ignoreMissingPathCase = platform === "darwin" || platform === "win32";
  const provideFsPath = <A, E, R>(ef: Effect.Effect<A, E, R>) =>
    ef.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const resolveCheckout = yield* provideFsPath(makeResolveSkillCheckoutEvidence("inventory")).pipe(
    Effect.provideService(TaskFolderStore, taskFolderStore),
  );
  const resolveTrackedFolders = yield* provideFsPath(makeResolveSkillTrackedFolders).pipe(
    Effect.provideService(TaskFolderStore, taskFolderStore),
  );
  const internalPathGuard = Option.isSome(serverConfig)
    ? yield* makeServerInternalPathGuard.pipe(
        Effect.provideService(ServerConfig.ServerConfig, serverConfig.value),
      )
    : undefined;
  const isInternalCanonicalPath = (canonicalPath: string) =>
    internalPathGuard !== undefined && internalPathGuard.isProtectedCanonicalPath(canonicalPath);
  const currentEnvironmentId = Option.isSome(serverEnvironment)
    ? serverEnvironment.value.getEnvironmentId
    : Effect.succeed("local-environment" as EnvironmentId);
  const currentSettings = Option.isSome(serverSettings)
    ? serverSettings.value.getSettings.pipe(Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS))
    : Effect.succeed(DEFAULT_SERVER_SETTINGS);

  const previewSemaphore = Semaphore.makeUnsafe(SKILL_INVENTORY_MAX_RUNNING_JOBS);
  const runningJobs = new Map<string, ActiveJob>();
  const queuedJobs = new Map<string, ActiveJob>();
  const generations = new Map<string, GenerationEntry>();
  const sessionHandles = new Map<SkillSnapshotId, SessionHandle>();
  const homeRevisions = new Map<EnvironmentId, number>();
  const getHomeRevision = (environmentId: EnvironmentId) => homeRevisions.get(environmentId) ?? 0;
  const expiryLock = Semaphore.makeUnsafe(1);
  let expiryFiber: Fiber.Fiber<void, never> | null = null;
  let scheduledExpiryAt = Infinity;

  const deleteGeneration = (id: string) => {
    if (!generations.delete(id)) return;
    for (const [sid, h] of sessionHandles) if (h.generationId === id) sessionHandles.delete(sid);
  };
  if (placementChanges !== undefined) {
    yield* placementChanges.subscribe((change) => {
      if (change.kind === "operation" && changesHomeSkills(change)) {
        homeRevisions.set(change.environmentId, getHomeRevision(change.environmentId) + 1);
      }
      for (const [id, generation] of generations) {
        if (
          generation.subject !== null &&
          subjectMatchesPlacementChange(generation.subject, change)
        ) {
          deleteGeneration(id);
        }
      }
      for (const job of runningJobs.values()) {
        if (subjectMatchesPlacementChange(job.subject, change)) job.invalidated = true;
      }
      if (change.kind === "project-retired") {
        for (const job of queuedJobs.values()) {
          if (job.subject.projectId === change.projectId) job.invalidated = true;
        }
      }
    });
  }

  const evictPayload = (incoming: ReadonlySet<AuthSessionId>) => {
    const payloadCounts = new Map<AuthSessionId, number>(
      Array.from(incoming, (sessionId) => [sessionId, 1]),
    );
    for (const g of generations.values()) {
      for (const sessionId of g.sessions) {
        payloadCounts.set(sessionId, (payloadCounts.get(sessionId) ?? 0) + 1);
      }
    }
    let victim: string | undefined;
    let highestShare = 0;
    for (const [id, g] of generations) {
      // A shared payload consumes a slot for each owner; protect the owner with the fewest slots.
      let share = Infinity;
      for (const sessionId of g.sessions) share = Math.min(share, payloadCounts.get(sessionId)!);
      if (share > highestShare) {
        victim = id;
        highestShare = share;
      }
    }
    if (victim !== undefined) deleteGeneration(victim);
  };

  const discardExpired = (now: number) => {
    for (const [id, g] of generations) if (now >= g.expiresAt) deleteGeneration(id);
  };
  const nextExpiryAt = () => Math.min(...Array.from(generations.values(), (g) => g.expiresAt));

  // The expiry lock serializes replacement with the timer's own sweep.
  const rearmExpiryTimer = Effect.fnUntraced(function* (): Effect.fn.Return<void> {
    if (nextExpiryAt() === scheduledExpiryAt) return;
    if (expiryFiber !== null) yield* Fiber.interrupt(expiryFiber);
    const earliest = nextExpiryAt();
    expiryFiber = null;
    scheduledExpiryAt = earliest;
    if (earliest === Infinity) return;
    expiryFiber = yield* Effect.forkIn(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* Effect.sleep(Duration.millis(Math.max(0, earliest - now)));
        yield* expiryLock.withPermit(
          Effect.uninterruptible(
            Effect.gen(function* () {
              expiryFiber = null;
              scheduledExpiryAt = Infinity;
              discardExpired(yield* Clock.currentTimeMillis);
              yield* rearmExpiryTimer();
            }),
          ),
        );
      }),
      serviceScope,
      { startImmediately: true, uninterruptible: false },
    );
  });
  const syncExpiryTimer = expiryLock.withPermit(Effect.uninterruptible(rearmExpiryTimer()));

  const releaseSession = Effect.fn("SkillInventory.releaseSession")(function* (
    sessionId: AuthSessionId,
    binding?: SkillInventoryPrivateBinding,
  ) {
    const boundHandle =
      binding && mutationBinding in binding ? binding[mutationBinding] : undefined;
    const handle = binding && sessionHandles.get(binding.snapshotId);
    const retain =
      handle?.sessionId === sessionId && handle === boundHandle && binding?.isCurrent();
    if (retain && binding) {
      handle.retainedBy = binding;
      // The generation may share its session set with the scan job.
      const generation = generations.get(handle.generationId)!;
      generation.sessions = new Set(generation.sessions);
    }
    for (const job of runningJobs.values()) job.sessions.delete(sessionId);
    for (const job of queuedJobs.values()) job.sessions.delete(sessionId);
    for (const [id, h] of sessionHandles)
      if (h.sessionId === sessionId && !(retain && h === handle)) sessionHandles.delete(id);
    for (const [id, g] of generations) {
      if (retain && id === handle.generationId) continue;
      g.sessions.delete(sessionId);
      if (g.sessions.size === 0) deleteGeneration(id);
    }
    yield* syncExpiryTimer;
  });

  const storeGeneration = Effect.fnUntraced(function* (
    owner: ActiveJob | AuthSessionId,
    completedAt: number,
    payload: SnapshotPayload,
  ) {
    if (typeof owner !== "string") {
      const { homeRevision, environmentId } = owner.subject;
      if (
        owner.invalidated ||
        (homeRevision !== null && homeRevision !== getHomeRevision(environmentId))
      ) {
        return yield* new SkillInventoryError({ reason: "snapshot-changed" });
      }
    }
    const canonicalKey = typeof owner === "string" ? null : owner.key;
    const ownerSessionId = typeof owner === "string" ? owner : null;
    const sessions = typeof owner === "string" ? new Set([owner]) : owner.sessions;
    if (sessions.size === 0) return yield* new SkillInventoryError({ reason: "cursor-expired" });
    discardExpired(completedAt);
    if (canonicalKey !== null) {
      for (const g of generations.values())
        if (g.canonicalKey === canonicalKey) g.canonicalKey = null;
    } else if (ownerSessionId !== null) {
      const owned = [...generations.values()].filter(
        (g) => g.canonicalKey === null && g.ownerSessionId === ownerSessionId,
      );
      while (owned.length >= MAX_PRIVATE_GENERATIONS_PER_SESSION)
        deleteGeneration(owned.shift()!.generationId);
    }
    const gen: GenerationEntry = {
      generationId: newOpaqueId(),
      canonicalKey,
      ownerSessionId,
      sessions,
      expiresAt: completedAt + SKILL_INVENTORY_CACHE_TTL_MS,
      payload,
      subject: typeof owner === "string" ? null : owner.subject,
    };
    if (generations.size >= SKILL_INVENTORY_CACHE_MAX_ENTRIES) evictPayload(sessions);
    generations.set(gen.generationId, gen);
    yield* syncExpiryTimer;
    return gen;
  });

  const getCanonicalGeneration = (jobKey: string, now: number) => {
    for (const [id, g] of generations) {
      if (g.canonicalKey !== jobKey) continue;
      if (now >= g.expiresAt) return undefined;
      generations.delete(id);
      generations.set(id, g);
      return g;
    }
    return undefined;
  };

  const mintSessionHandle = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    sessionId: AuthSessionId,
    target: ResolvedTarget,
    grantTier: SkillGrantTier,
    includePlacements: boolean,
    generation: GenerationEntry,
    now: number,
  ) {
    if (!generations.has(generation.generationId) || now >= generation.expiresAt) {
      return yield* new SkillInventoryError({ reason: "cursor-expired" });
    }
    const evictOldest = (owner: AuthSessionId) => {
      for (const [id, h] of sessionHandles)
        if (h.sessionId === owner) return sessionHandles.delete(id);
      return false;
    };
    const counts = new Map<AuthSessionId, number>();
    for (const h of sessionHandles.values())
      counts.set(h.sessionId, (counts.get(h.sessionId) ?? 0) + 1);
    for (
      let c = counts.get(sessionId) ?? 0;
      c >= SKILL_INVENTORY_CACHE_MAX_ENTRIES && evictOldest(sessionId);
      c -= 1
    ) {
      counts.set(sessionId, c - 1);
    }
    while (sessionHandles.size >= MAX_TOTAL_HANDLES) {
      const loudest = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
      if (loudest === undefined || loudest[1] <= 0 || !evictOldest(loudest[0])) break;
      counts.set(loudest[0], loudest[1] - 1);
    }
    const snapshotId = newOpaqueId();
    generation.sessions.add(sessionId);
    sessionHandles.set(snapshotId, {
      generationId: generation.generationId,
      environmentId,
      sessionId,
      logicalTargetKey: target.logicalKey,
      checkoutBinding: target.checkoutBinding,
      grantTier,
      includePlacements,
    });
    return snapshotId;
  });

  /** Checks expiry and ownership strictly BEFORE refreshing any LRU recency. */
  const resolveAuthorizedHandle = Effect.fnUntraced(function* (
    snapshotId: SkillSnapshotId,
    environmentId: EnvironmentId,
    sessionId: AuthSessionId,
    resolvedTarget: ResolvedTarget,
    now: number,
    requireGrantTier?: SkillGrantTier,
  ) {
    const handle = sessionHandles.get(snapshotId);
    const generation = handle === undefined ? undefined : generations.get(handle.generationId);
    if (!handle || handle.retainedBy || !generation || now >= generation.expiresAt) {
      return yield* new SkillInventoryError({ reason: "cursor-expired" });
    }
    if (
      handle.environmentId !== environmentId ||
      handle.sessionId !== sessionId ||
      handle.logicalTargetKey !== resolvedTarget.logicalKey ||
      (requireGrantTier !== undefined && handle.grantTier !== requireGrantTier)
    ) {
      return yield* new SkillInventoryError({ reason: "cursor-invalid" });
    }
    sessionHandles.delete(snapshotId);
    sessionHandles.set(snapshotId, handle);
    generations.delete(generation.generationId);
    generations.set(generation.generationId, generation);
    return { handle, generation };
  });

  const isScratchWorkspaceRoot = (workspaceRoot: string) =>
    Option.isSome(serverConfig) &&
    isScratchFolderRoot(workspaceRoot, serverConfig.value.baseDir, path, platform);

  const trackedFoldersFingerprint = (folders: ReadonlyArray<{ readonly path: string }>) =>
    folders.length === 0
      ? "none"
      : hashId(
          "t3-tracked:v1",
          String(folders.length),
          ...folders
            .slice(0, SKILL_TRACKED_FOLDERS_MAX)
            .map((f) => (path.isAbsolute(f.path) ? path.resolve(f.path) : f.path)),
        );

  const resolveProjectionTarget = Effect.fn("SkillInventory.resolveProjectionTarget")(function* (
    target: SkillInventoryTarget,
  ): Effect.fn.Return<ResolvedTarget, SkillInventoryError> {
    if (target.kind === "environment") {
      return {
        kind: "environment",
        target,
        logicalKey: "environment",
        checkoutBinding: "environment",
      };
    }
    const unavailable = () => new SkillInventoryError({ reason: "target-unavailable" });
    let projectId: ProjectId;
    let worktreePath: string | null = null;
    let logicalKey: string;
    if (target.kind === "project") {
      projectId = target.projectId;
      logicalKey = `project:${target.projectId}`;
    } else {
      const thread = yield* projections
        .findThread(target.threadId)
        .pipe(Effect.mapError(unavailable));
      if (thread === null || thread.deletedAt !== null) return yield* unavailable();
      projectId = thread.projectId;
      worktreePath = thread.worktreePath;
      logicalKey = `thread:${target.threadId}`;
    }
    const project = yield* projects.get(projectId).pipe(Effect.mapError(unavailable));
    if (Option.isNone(project)) return yield* unavailable();
    const root = path.resolve(project.value.workspaceRoot);
    if (isScratchWorkspaceRoot(root)) {
      if (target.kind === "project") return yield* unavailable();
      return {
        kind: "environment",
        target,
        logicalKey,
        checkoutBinding: `${logicalKey}:scratch:${projectId}`,
      };
    }
    const fp = trackedFoldersFingerprint(project.value.trackedFolders);
    return {
      kind: "checkout",
      target,
      logicalKey,
      checkoutBinding:
        target.kind === "project"
          ? `${logicalKey}:${root}:${fp}`
          : `${logicalKey}:${projectId}:${root}:${worktreePath ?? ""}:${fp}`,
      projectId,
      workspaceRoot: root,
      worktreePath,
      trackedFolders: project.value.trackedFolders,
    };
  });

  const resolveVerifiedCheckout = Effect.fn("SkillInventory.resolveVerifiedCheckout")(function* (
    target: Extract<ResolvedTarget, { kind: "checkout" }>,
  ) {
    const unavailable = () => new SkillInventoryError({ reason: "target-unavailable" });
    const { checkout: resolved, registered } = yield* resolveCheckout({
      projectId: target.projectId,
      workspaceRoot: target.workspaceRoot,
      worktreePath: target.worktreePath,
    }).pipe(Effect.mapError(unavailable));
    const cwd = resolved.kind === "worktree-missing" ? resolved.registeredCwd : resolved.cwd;
    const info = yield* fileSystem.lstat(cwd).pipe(Effect.mapError(unavailable));
    if (info.type !== "Directory" || Option.isNone(info.ino)) return yield* unavailable();
    return {
      resolved,
      cwd,
      identity: { dev: info.dev, ino: info.ino.value },
      ...(registered.status === "found" &&
      !registered.traversedLeafSymlink &&
      Option.isSome(registered.info.ino) &&
      pathWithinByteCap(registered.canonicalPath)
        ? {
            registration: {
              projectId: target.projectId,
              path: registered.canonicalPath,
              stat: { dev: registered.info.dev, ino: registered.info.ino.value },
            },
          }
        : {}),
    };
  });

  const verifyLiveCheckoutForSnapshot = Effect.fn("SkillInventory.verifyLiveCheckoutForSnapshot")(
    function* (resolvedTarget: ResolvedTarget, expected: VerifiedCheckout | null) {
      if (resolvedTarget.kind === "environment") return;
      const current = yield* resolveVerifiedCheckout(resolvedTarget);
      if (
        expected === null ||
        expected.resolved.kind !== current.resolved.kind ||
        expected.cwd !== current.cwd ||
        !sameIdentity(expected.identity, current.identity)
      ) {
        return yield* new SkillInventoryError({ reason: "snapshot-changed" });
      }
    },
  );

  const filterLaunchCwdStatusSkills = (
    skills: ReadonlyArray<ServerProviderSkill>,
    cwd: string | null,
  ) => {
    const launchCwd = Option.isSome(serverConfig) ? path.resolve(serverConfig.value.cwd) : null;
    if (cwd === null || launchCwd === null || path.resolve(cwd) === launchCwd) {
      return skills.filter((s) => !isActivePromptProjectScope(s.scope));
    }
    const home = Option.getOrUndefined(homeDirectory);
    const rHome = home === undefined ? null : path.resolve(home);
    const rTarget = path.resolve(cwd);
    const homeInLaunch =
      rHome !== null && rHome !== launchCwd && isWithinRoot(path, rHome, launchCwd);
    const personalRoots =
      rHome === launchCwd
        ? [
            ".config/opencode/skills",
            ".agents/skills",
            ".claude/skills",
            ".grok/skills",
            ".codex/skills",
          ].map((f) => path.join(rHome, f))
        : [];
    return skills.filter((skill) => {
      if (isActivePromptProjectScope(skill.scope)) return false;
      if (skill.scope !== undefined || !isAbsoluteLocalSkillPath(skill.path)) return true;
      const r = path.resolve(skill.path);
      return (
        !isWithinRoot(path, r, launchCwd) ||
        (homeInLaunch && isWithinRoot(path, r, rHome!) && !isWithinRoot(path, r, rTarget)) ||
        personalRoots.some((root) => isWithinRoot(path, r, root))
      );
    });
  };

  const collectHeldProviders = Effect.fn("SkillInventory.collectHeldProviders")(function* (
    lexicalCwd: string | null,
    canonicalCwd: string | null,
    now: number,
  ) {
    const instances: Array<SkillInventoryInstanceStatus> = [];
    const providerListings: Array<ProviderListing> = [];
    if (Option.isNone(providerRegistry)) {
      return {
        instances,
        instancesTruncated: false,
        observationsTruncated: false,
        providerListings,
        allProviders: [] as ReadonlyArray<ServerProvider>,
      };
    }
    const registry = providerRegistry.value;
    const providers = yield* registry.getProviders;
    const folderDiscoveryIds = new Set(
      Option.isSome(instanceRegistry)
        ? (yield* instanceRegistry.value.listInstances)
            .filter((i) => i.machineSkillDiscovery !== undefined)
            .map((i) => i.instanceId)
        : [],
    );
    let totalObs = 0;
    let observationsTruncated = false;

    for (const provider of providers) {
      let status: SkillInventoryInstanceStatus["status"] = "held";
      let selected: ReadonlyArray<ServerProviderSkill> = [];
      let source: ProviderListing["source"] = { kind: "machine", s0WinnerPaths: new Map() };

      if (!provider.enabled) {
        status = "disabled";
      } else {
        const snap =
          lexicalCwd === null && canonicalCwd === null
            ? undefined
            : provider.workspaceSnapshots?.find(
                (c) =>
                  (lexicalCwd !== null && c.cwd === lexicalCwd) ||
                  (canonicalCwd !== null && c.cwd === canonicalCwd),
              );
        if (snap !== undefined) {
          selected = snap.skills;
          const inv = yield* registry.workspaceSkillInventory({
            instanceId: provider.instanceId,
            cwd: snap.cwd,
            ...(canonicalCwd !== null ? { scanCwd: canonicalCwd } : {}),
          });
          source = {
            kind: "workspace-snapshot",
            cwd: snap.cwd,
            scanDirectory: workspaceSnapshotScanDirectory(snap),
            currentScan: inv.outcome === "current",
          };
          if (
            inv.outcome === "stale" ||
            provider.status === "error" ||
            !isProviderWorkspaceSnapshotCurrent(snap, now) ||
            isProviderSkillListPending(snap)
          ) {
            status = "stale";
          }
        } else {
          const machineInv = yield* registry.workspaceSkillInventory({
            instanceId: provider.instanceId,
            cwd: null,
          });
          const targetCwd = canonicalCwd ?? lexicalCwd;
          const hasMachine =
            machineInv.outcome !== "unsupported" && machineInv.machineSkills !== undefined;
          selected = hasMachine
            ? machineInv.machineSkills.filter((s) => !isActivePromptProjectScope(s.scope))
            : filterLaunchCwdStatusSkills(provider.skills, targetCwd);
          // Match S0 resolveExistingSkill({ cwd: null }) raw catalog so edit tokens never disagree.
          const s0Raw =
            folderDiscoveryIds.has(provider.instanceId) && hasMachine
              ? machineInv.machineSkills
              : provider.skills.filter((s) => !isActivePromptProjectScope(s.scope));
          source = {
            kind: "machine",
            s0WinnerPaths: new Map(
              [...activePromptSkillsByName(s0Raw)].map(([k, s]) => [k, s.path] as const),
            ),
          };
          const folderInv =
            targetCwd === null
              ? machineInv
              : yield* registry.workspaceSkillInventory({
                  instanceId: provider.instanceId,
                  cwd: targetCwd,
                });
          const hasSkills = selected.length > 0;
          const down =
            !provider.installed ||
            provider.status === "error" ||
            provider.availability === "unavailable" ||
            folderInv.outcome === "failed" ||
            machineInv.outcome === "failed";
          status =
            !hasSkills &&
            (STORAGE_ONLY_DRIVERS.has(provider.driver) ||
              (folderInv.outcome === "unsupported" && machineInv.outcome === "unsupported"))
              ? "unsupported"
              : down || machineInv.outcome === "missing" || machineInv.outcome === "scanning"
                ? hasSkills
                  ? "stale"
                  : "unavailable"
                : folderInv.outcome === "stale" || machineInv.outcome === "stale"
                  ? "stale"
                  : targetCwd !== null &&
                      !hasSkills &&
                      (folderInv.outcome === "missing" || folderInv.outcome === "scanning")
                    ? "unavailable"
                    : "held";
        }
      }

      if (instances.length < SKILL_INVENTORY_MAX_INSTANCES)
        instances.push({ instanceId: provider.instanceId, driver: provider.driver, status });
      if (provider.enabled && selected.length > 0) {
        const rem = MAX_HELD_OBSERVATIONS - totalObs;
        if (rem <= 0) observationsTruncated = true;
        else {
          if (selected.length > rem) observationsTruncated = true;
          const slice = selected.slice(0, rem);
          providerListings.push({ provider, skills: slice, source });
          totalObs += slice.length;
        }
      }
    }
    return {
      instances,
      instancesTruncated: providers.length > SKILL_INVENTORY_MAX_INSTANCES,
      observationsTruncated,
      providerListings,
      allProviders: providers,
    };
  });

  const buildInventoryPayload = Effect.fn("SkillInventory.buildInventoryPayload")(
    function* (input: {
      readonly mode: "lexical" | "canonical";
      readonly checkout: SkillInventoryPage["checkout"];
      readonly grantTier: SkillGrantTier;
      readonly pending: boolean;
      readonly reservePlacementStatus?: boolean;
      readonly verifiedCheckout: VerifiedCheckout | null;
      readonly displayCwd: string | null;
      readonly held: {
        readonly instances: ReadonlyArray<SkillInventoryInstanceStatus>;
        readonly instancesTruncated: boolean;
        readonly observationsTruncated: boolean;
        readonly providerListings: ReadonlyArray<ProviderListing>;
      };
      readonly initialTruncated: boolean;
      readonly enrichSkill?: (
        listing: ProviderListing,
        skill: ServerProviderSkill,
        pinKey: string | null,
      ) => Effect.Effect<EnrichedCandidate>;
      readonly scanSupplementalInto?: (
        drafts: Map<SkillRowId, RowDraft>,
        addAlias: (draft: RowDraft, alias: PrivateAlias) => void,
      ) => Effect.Effect<boolean>;
    }): Effect.fn.Return<SnapshotPayload> {
      const home = Option.getOrUndefined(homeDirectory);
      let truncated =
        input.initialTruncated || input.held.instancesTruncated || input.held.observationsTruncated;
      const drafts = new Map<SkillRowId, RowDraft>();
      const rankLists: Array<ActivePromptCatalogInstanceList<RankedSkill>> = [];

      const addAlias = (draft: RowDraft, alias: PrivateAlias) => {
        if (
          !pathWithinByteCap(alias.lexicalPath) ||
          (alias.approvedRootPath !== null && !pathWithinByteCap(alias.approvedRootPath)) ||
          (alias.approvedBoundaryPath !== null && !pathWithinByteCap(alias.approvedBoundaryPath))
        ) {
          truncated = true;
          return;
        }
        const key = `${alias.rootId}\0${alias.aliasId}`;
        if (!draft.aliasesByKey.has(key)) draft.aliasesByKey.set(key, alias);
      };

      for (const listing of input.held.providerListings) {
        const { provider, skills } = listing;
        const channels = deliveryChannelsForDriver(provider.driver);
        const ranked: Array<RankedSkill> = [];
        const chosenObs = new Map<string, { readonly index: number; readonly enabled: boolean }>();
        const items: Array<{
          readonly cand: EnrichedCandidate;
          readonly skill: ServerProviderSkill;
          readonly listingOrder: number;
          readonly pinKey: string | null;
          readonly isFile: boolean;
        }> = [];

        for (let listingOrder = 0; listingOrder < skills.length; listingOrder += 1) {
          const skill = skills[listingOrder]!;
          const isFile = isAbsoluteLocalSkillPath(skill.path);
          const pinKey = normalizePinKey(skill.name);
          const cand =
            input.enrichSkill !== undefined
              ? yield* input.enrichSkill(listing, skill, pinKey)
              : lexicalCandidate(
                  isFile
                    ? hashId("t3-skill-copy:lexical:v1", activePromptLexicalCopyId(skill.path))
                    : hashId("t3-skill-copy:synthetic:v1", provider.instanceId, skill.path),
                  provenanceFromHeldSkill(skill, input.displayCwd, home, path),
                  skill.path,
                );
          if (cand.truncated) truncated = true;
          if (pinKey !== null) {
            ranked.push({
              name: pinKey,
              path: skill.path,
              scope: skill.scope,
              enabled: skill.enabled,
              copyId: cand.copyId,
            });
            const dedupKey = `${pinKey}\0${cand.copyId}`;
            const prev = chosenObs.get(dedupKey);
            if (prev === undefined || (!prev.enabled && skill.enabled))
              chosenObs.set(dedupKey, { index: listingOrder, enabled: skill.enabled });
          }
          items.push({ cand, skill, listingOrder, pinKey, isFile });
        }
        rankLists.push({ instanceId: provider.instanceId, status: "ready", skills: ranked });
        const winnerByPinKey = activePromptSkillsByName(ranked);

        for (let i = 0; i < items.length; i += 1) {
          const { cand, skill, listingOrder, pinKey, isFile } = items[i]!;
          const desc = truncateLabel(skill.shortDescription ?? skill.description ?? "");
          let draft = drafts.get(cand.copyId);
          if (draft === undefined) {
            draft = {
              copyId: cand.copyId,
              identityMode: cand.identityMode,
              kind: isFile ? "file" : "virtual",
              origin: "provider",
              provenance: cand.provenance,
              protectedByServerState: cand.protectedByServerState,
              name: truncateLabel(skill.displayName ?? "") ?? truncateLabel(skill.name) ?? "skill",
              description: desc,
              canonicalPath: cand.canonicalPath,
              stat: cand.stat,
              aliasesByKey: new Map(),
              observations: [],
              observationsTruncated: false,
              eligibleWinners: [],
            };
            drafts.set(cand.copyId, draft);
          } else {
            draft.origin = "provider";
            draft.provenance = strongerProvenance(draft.provenance, cand.provenance);
            draft.protectedByServerState ||= cand.protectedByServerState;
            draft.description ??= desc;
          }
          if (cand.alias !== null) addAlias(draft, cand.alias);
          if (pinKey !== null && chosenObs.get(`${pinKey}\0${cand.copyId}`)?.index !== i) continue;

          const winnerId = pinKey === null ? undefined : winnerByPinKey.get(pinKey)?.copyId;
          const resolution: SkillInventoryObservation["resolution"] = !skill.enabled
            ? "disabled"
            : pinKey === null
              ? "none"
              : winnerId === undefined || winnerId === cand.copyId
                ? "winner"
                : "shadowed";

          let retainedObs = false;
          if (draft.observations.length < SKILL_INVENTORY_MAX_OBSERVATIONS_PER_ROW) {
            draft.observations.push({
              instanceId: provider.instanceId,
              driver: provider.driver,
              nativeName: truncateLabel(skill.name) ?? "skill",
              pinKey,
              enabled: skill.enabled,
              observationKind: isFile ? "native" : "synthetic",
              provenance: cand.provenance,
              ...(resolution === "disabled"
                ? { disabledReason: "provider-disabled" as const }
                : {}),
              deliveryChannels: channels,
              ...(skill.userInvocable === undefined ? {} : { userInvocable: skill.userInvocable }),
              ...(skill.userInvocationOnly === undefined
                ? {}
                : { userInvocationOnly: skill.userInvocationOnly }),
              listingOrder,
              resolution,
              ...(resolution === "shadowed" && winnerId !== undefined
                ? { shadowedByCopyId: winnerId }
                : {}),
            });
            retainedObs = true;
          } else {
            draft.observationsTruncated = true;
            truncated = true;
          }

          if (
            isFile &&
            resolution === "winner" &&
            pinKey !== null &&
            input.mode === "canonical" &&
            retainedObs &&
            cand.identityMode === "canonical" &&
            cand.editCwd !== undefined &&
            !draft.eligibleWinners.some(
              (w) =>
                w.instanceId === provider.instanceId &&
                activePromptSkillKey(w.skillName) === pinKey,
            )
          ) {
            draft.eligibleWinners.push({
              instanceId: provider.instanceId,
              driver: provider.driver,
              skillName: skill.name,
              lexicalFilePath: cand.lexicalFilePath,
              editCwd: cand.editCwd,
            });
          }
        }
      }

      if (
        input.scanSupplementalInto !== undefined &&
        (yield* input.scanSupplementalInto(drafts, addAlias))
      )
        truncated = true;

      const foreignRanks = new Map<string, number>();
      const catalog = mergeActivePromptCatalog(
        rankLists,
        input.displayCwd,
        (skill) => skill.copyId,
      );
      for (const skill of catalog.skills) {
        activePromptCatalogDeliveryOrder(skill, null).forEach((copy, rank) =>
          foreignRanks.set(`${skill.name}\0${copy.id}`, rank),
        );
      }

      const rows: Array<SkillInventoryRow> = [];
      const rowJsonBytes: Array<number> = [];
      const descriptors =
        input.mode === "canonical" ? new Map<SkillRowId, PrivateDescriptor>() : null;
      const retainedLimit =
        MAX_RETAINED_SNAPSHOT_BYTES - (input.reservePlacementStatus ? placementStatusBytes : 0);
      let retainedBytes = jsonByteLength(input.held.instances);

      for (const draft of [...drafts.values()].sort((a, b) => compareAscii(a.copyId, b.copyId))) {
        if (rows.length >= MAX_ROWS_PER_SNAPSHOT) {
          truncated = true;
          break;
        }
        const sortedAliases = [...draft.aliasesByKey.values()].sort(
          (a, b) => compareAscii(a.rootId, b.rootId) || compareAscii(a.aliasId, b.aliasId),
        );
        const aliasesTruncated = sortedAliases.length > SKILL_INVENTORY_MAX_ALIASES_PER_ROW;
        if (aliasesTruncated) truncated = true;
        const cappedAliases = sortedAliases.slice(0, SKILL_INVENTORY_MAX_ALIASES_PER_ROW);
        const isProtected = draft.protectedByServerState || PROVENANCE_RANK[draft.provenance] < 10;
        const row: SkillInventoryRow = {
          copyId: draft.copyId,
          identityMode: draft.identityMode,
          kind: draft.kind,
          origin: draft.origin,
          state: SKILL_INVENTORY_STATES[0],
          provenance: draft.provenance,
          name: draft.name,
          ...(draft.description === undefined ? {} : { description: draft.description }),
          protected: isProtected,
          aliases:
            input.mode === "canonical"
              ? cappedAliases.map((a) => ({ aliasId: a.aliasId, rootId: a.rootId }))
              : [],
          aliasesTruncated: input.mode === "canonical" ? aliasesTruncated : false,
          observations: draft.observations.map((obs) => {
            if (draft.kind !== "file" || obs.resolution !== "winner" || obs.pinKey === null)
              return obs;
            const rank = foreignRanks.get(`${obs.pinKey}\0${draft.copyId}`);
            return rank === undefined ? obs : { ...obs, foreignRank: rank };
          }),
          observationsTruncated: draft.observationsTruncated,
        };
        const descriptor: PrivateDescriptor | null =
          descriptors === null || draft.canonicalPath === null || draft.stat === null
            ? null
            : {
                canonicalPath: draft.canonicalPath,
                stat: draft.stat,
                aliases: cappedAliases,
                eligibleWinners:
                  isProtected ||
                  draft.origin !== "provider" ||
                  input.checkout === "worktree-missing"
                    ? []
                    : [...draft.eligibleWinners].sort(
                        (a, b) =>
                          compareAscii(a.instanceId, b.instanceId) ||
                          compareAscii(
                            activePromptSkillKey(a.skillName),
                            activePromptSkillKey(b.skillName),
                          ),
                      ),
              };
        const rowBytes = jsonByteLength(row);
        const entryBytes = rowBytes + estimateDescriptorBytes(descriptor) + 64;
        if (retainedBytes + entryBytes > retainedLimit) {
          truncated = true;
          break;
        }
        retainedBytes += entryBytes;
        rows.push(row);
        rowJsonBytes.push(rowBytes);
        if (descriptors !== null && descriptor !== null) descriptors.set(row.copyId, descriptor);
      }

      // Write evidence uses spare capacity so the S1 rows and pagination keep their byte budget.
      let spareBytes = retainedLimit - retainedBytes;
      let verifiedCheckout = input.verifiedCheckout;
      const registration = verifiedCheckout?.registration;
      if (registration !== undefined && verifiedCheckout !== null) {
        const bytes = 64 + utf8Len(registration.projectId) + utf8Len(registration.path);
        if (spareBytes < bytes) {
          const { registration: _, ...readCheckout } = verifiedCheckout;
          verifiedCheckout = readCheckout;
        } else spareBytes -= bytes;
      }
      for (const descriptor of descriptors?.values() ?? []) {
        for (const alias of descriptor.aliases) {
          if (alias.ancestry === null) continue;
          if (spareBytes < 96) alias.ancestry = null;
          else spareBytes -= 96;
        }
      }

      const coverage: SkillInventoryPage["coverage"] =
        input.grantTier === "narrow"
          ? "partial-no-fs-read"
          : truncated
            ? "partial-truncated"
            : input.pending
              ? "partial-pending"
              : "held";
      return {
        checkout: input.checkout,
        coverage,
        instances: input.held.instances,
        instancesTruncated: input.held.instancesTruncated,
        rows,
        rowJsonBytes,
        spareBytes,
        envelopeBaseBytes: jsonByteLength({
          snapshotId: TEMPLATE_SNAPSHOT_ID,
          checkout: input.checkout,
          coverage,
          instances: input.held.instances,
          instancesTruncated: input.held.instancesTruncated,
          rows: [],
          nextCursor: null,
        } satisfies SkillInventoryPage),
        descriptors,
        verifiedCheckout,
      };
    },
  );

  const collectProtectedRoots = Effect.fn("SkillInventory.collectProtectedRoots")(function* (
    cwd: string | null,
    providers: ReadonlyArray<ServerProvider>,
    resolveCached: (candidate: string) => Effect.Effect<BoundedPathResolution>,
  ) {
    const byDirectory = new Map<string, SkillProvenance>();
    const addRoot = (directory: string, provenance: SkillProvenance) => {
      const norm = path.resolve(directory);
      const prev = byDirectory.get(norm);
      byDirectory.set(norm, prev === undefined ? provenance : strongerProvenance(prev, provenance));
    };
    const settings = yield* currentSettings;
    const home = Option.getOrUndefined(homeDirectory);
    const inHome = <A, E, R>(ef: Effect.Effect<A, E, R>) =>
      home === undefined ? ef : ef.pipe(Effect.provideService(HostProcess.HomeDirectory, home));

    for (const provider of providers) {
      if (!CLAUDE_FAMILY_DRIVERS.has(provider.driver)) continue;
      const entry = settings.providerInstances[provider.instanceId];
      const homePath = (entry?.config as { readonly homePath?: unknown } | undefined)?.homePath;
      const env = yield* inHome(
        mergeProviderInstanceEnvironment(entry?.environment, hostEnvironment),
      );
      for (const root of yield* inHome(
        claudeProtectedSkillRoots(
          { homePath: typeof homePath === "string" ? homePath : "" },
          cwd,
          env,
        ),
      ).pipe(Effect.provideService(Path.Path, path))) {
        addRoot(root.directory, root.provenance);
      }
    }
    if (Option.isSome(instanceRegistry)) {
      for (const inst of yield* instanceRegistry.value.listInstances) {
        if (inst.managedSkillRoots === undefined) continue;
        for (const root of yield* inst
          .managedSkillRoots(cwd)
          .pipe(Effect.orElseSucceed(() => []))) {
          addRoot(
            root.directory,
            classifyManagedRootPath(path, root.directory, root.kind, inst.driverKind),
          );
        }
      }
    }
    const deduped = [...byDirectory.entries()];
    let truncated = deduped.length > MAX_PROTECTED_ROOTS;
    const roots: Array<{
      readonly directory: string;
      readonly real: { readonly path: string; readonly missing: number } | null;
      readonly provenance: SkillProvenance;
    }> = [];
    for (const [directory, provenance] of deduped.slice(0, MAX_PROTECTED_ROOTS)) {
      const resolved = yield* resolveCached(directory);
      if (resolved.status === "exhausted") truncated = true;
      roots.push({ directory, real: toResolvedRoot(resolved), provenance });
    }
    return { roots, truncated };
  });

  const matchProtectedRoot = Effect.fnUntraced(function* (
    roots: ReadonlyArray<{
      readonly directory: string;
      readonly real: { readonly path: string; readonly missing: number } | null;
      readonly provenance: SkillProvenance;
    }>,
    lexicalFile: string,
    canonicalFile: string,
    resolveCached: (candidate: string) => Effect.Effect<BoundedPathResolution>,
  ) {
    const lexical = path.resolve(lexicalFile);
    const real = { path: canonicalFile, missing: 0 };
    let matched: SkillProvenance | undefined;
    let matchedDepth = -1;
    let matchedClaudeSyncedPlugin = false;

    for (const root of roots) {
      let hits =
        isWithinExactRoot(path, lexical, root.directory) ||
        (root.real !== null && isWithinResolvedRoot(path, real, root.real, ignoreMissingPathCase));
      if (
        !hits &&
        root.real !== null &&
        ignoreMissingPathCase &&
        isWithinRoot(path, lexical, root.directory, true)
      ) {
        const prefix = lexical
          .split(path.sep)
          .slice(0, root.directory.split(path.sep).length)
          .join(path.sep);
        const aliasResolved = toResolvedRoot(yield* resolveCached(prefix));
        hits =
          aliasResolved !== null &&
          isWithinResolvedRoot(path, aliasResolved, root.real, ignoreMissingPathCase);
      }
      if (!hits) continue;
      if (
        root.provenance === "account-synced" &&
        root.directory.replaceAll("\\", "/").toLowerCase().endsWith("/plugins/synced")
      ) {
        matchedClaudeSyncedPlugin = true;
      }
      const depth = root.directory.split(path.sep).length;
      const syncedOverridesPlugin =
        root.provenance === "account-synced" && matched === "plugin" && depth > matchedDepth;
      const keepSynced =
        matched === "account-synced" && root.provenance === "plugin" && matchedDepth > depth;
      if (
        matched === undefined ||
        syncedOverridesPlugin ||
        (!keepSynced && strongerProvenance(matched, root.provenance) !== matched)
      ) {
        matched = root.provenance;
        matchedDepth = depth;
      }
    }
    return { provenance: matched, matchedClaudeSyncedPlugin };
  });

  const readPrefixBounded = Effect.fn("SkillInventory.readPrefixBounded")(function* (
    canonicalPath: string,
    expectedStat: FileStatId,
    maxBytes: number,
  ) {
    if (maxBytes <= 0)
      return { bytes: null as Uint8Array | null, readLength: 0, truncatedByBudget: true };
    let readLength = 0;
    let truncatedByBudget = false;
    const identity = mediaIdentityFromFileStatId(expectedStat);
    const result = yield* Effect.gen(function* () {
      const opened = yield* openMediaFile(canonicalPath, {
        ...(identity === undefined ? {} : { identity }),
        ...(internalPathGuard === undefined ? {} : { guard: internalPathGuard }),
      });
      if (opened === null) return null;
      if (BigInt(expectedStat.dev) !== opened.info.dev) return null;
      if (expectedStat.ino !== undefined && expectedStat.ino !== opened.info.ino) return null;
      if (maxBytes < MAX_PREFIX_BYTES && opened.info.size > BigInt(maxBytes)) {
        truncatedByBudget = true;
      }
      const toRead = Math.min(
        maxBytes,
        MAX_PREFIX_BYTES,
        opened.info.size > BigInt(MAX_PREFIX_BYTES) ? MAX_PREFIX_BYTES : Number(opened.info.size),
      );
      return toRead <= 0
        ? new Uint8Array(0)
        : yield* readMediaHandleBounded(canonicalPath, opened.handle, toRead, (n) => {
            readLength += n;
          });
    }).pipe(Effect.scoped, Effect.result);
    return {
      bytes: result._tag === "Success" ? result.success : null,
      readLength,
      truncatedByBudget,
    };
  });

  const observePlacementPath = Effect.fn("SkillInventory.observePlacementPath")(function* (
    candidate: string,
  ) {
    const stat = yield* fileSystem.lstat(candidate).pipe(Effect.result);
    if (stat._tag === "Failure") {
      return { kind: stat.failure.reason._tag === "NotFound" ? "missing" : "unverified" } as const;
    }
    const ino = Option.getOrUndefined(stat.success.ino);
    return ino === undefined || ino === 0n
      ? { kind: "unverified" as const }
      : {
          kind: "found" as const,
          type: stat.success.type,
          identity: { dev: stat.success.dev, ino },
        };
  });

  const verifyPlacementBoundary = Effect.fn("SkillInventory.verifyPlacementBoundary")(function* (
    target: PlacementTarget,
  ) {
    const boundary = yield* observePlacementPath(target.cwd);
    if (
      boundary.kind !== "found" ||
      boundary.type !== "Directory" ||
      !sameIdentity(boundary.identity, target.identity)
    ) {
      return yield* new SkillInventoryError({ reason: "snapshot-changed" });
    }
  });

  const observePlacementRoot = Effect.fn("SkillInventory.observePlacementRoot")(function* (
    target: PlacementTarget,
  ) {
    yield* verifyPlacementBoundary(target);
    const agents = yield* observePlacementPath(path.join(target.cwd, ".agents"));
    if (agents.kind !== "found") return agents.kind;
    if (agents.type !== "Directory" || agents.identity.dev !== target.identity.dev)
      return "conflict" as const;
    const directory = yield* observePlacementPath(path.join(target.cwd, ".agents", "skills"));
    if (directory.kind !== "found") return directory.kind;
    if (directory.type !== "Directory" || directory.identity.dev !== target.identity.dev)
      return "conflict" as const;
    return [agents.identity, directory.identity] as const;
  });

  const observePlacement = Effect.fn("SkillInventory.observePlacement")(function* (input: {
    readonly target: PlacementTarget;
    readonly parentIdentities: Effect.Success<ReturnType<typeof observePlacementRoot>>;
    readonly placement: PlacementStore.SkillPlacementRecord;
    readonly realization: PlacementStore.SkillRealizationRecord | undefined;
    readonly stateDirectory: string | null;
    readonly resolveCached: (candidate: string) => Effect.Effect<BoundedPathResolution>;
  }): Effect.fn.Return<{
    readonly observation: PlacementObservation;
    readonly definition?: {
      readonly lexical: string;
      readonly canonical: string;
      readonly stat: FileStatId;
    };
  }> {
    const { target, parentIdentities, placement, realization, stateDirectory, resolveCached } =
      input;
    if (typeof parentIdentities === "string") return { observation: parentIdentities };
    const entryPath = path.join(target.cwd, placement.rootKind, placement.leaf);
    if (!pathWithinByteCap(entryPath)) return { observation: "unverified" };
    const entry = yield* observePlacementPath(entryPath);
    if (entry.kind !== "found") return { observation: entry.kind };
    const witness = realization?.checkoutLocator;
    if (
      placement.intent === "unlinked" ||
      realization?.observedState !== "present" ||
      realization.entryIdentity === null ||
      witness === undefined ||
      realization.leaf !== placement.leaf ||
      realization.leafKey !== placement.leafKey ||
      realization.ownedRootId !==
        skillPhysicalRootKey({ boundaryIdentity: target.identity, rootFamily: "neutral" }) ||
      witness.scope !== target.scope ||
      witness.projectId !== target.projectId ||
      witness.checkoutKey !== (target.scope === "environment" ? null : target.checkoutKey) ||
      witness.boundaryPath !== target.cwd ||
      !matchesSerializedSkillIdentity(target.identity, witness.boundaryIdentity) ||
      !parentIdentities.every((identity, index) =>
        matchesSerializedSkillIdentity(identity, witness.parentIdentities[index]!),
      ) ||
      !sameIdentity(entry.identity, realization.entryIdentity)
    )
      return { observation: "conflict" };

    let expectedDirectory = entryPath;
    if (placement.mode === "link") {
      if (entry.type !== "SymbolicLink" || realization.literalTarget === null)
        return { observation: "conflict" };
      const literal = yield* fileSystem.readLink(entryPath).pipe(Effect.result);
      if (literal._tag === "Failure") return { observation: "unverified" };
      if (literal.success !== realization.literalTarget) return { observation: "conflict" };
      if (stateDirectory === null) return { observation: "unverified" };
      expectedDirectory = path.join(
        stateDirectory,
        "library",
        "materialized",
        "v1",
        placement.packageId,
        realization.revisionId.slice("sha256:".length),
        placement.componentId,
      );
      if (literal.success !== expectedDirectory) return { observation: "conflict" };
    } else if (entry.type !== "Directory" || realization.treeFingerprint === null) {
      return { observation: "conflict" };
    }

    const lexical = path.join(entryPath, "SKILL.md");
    const canonical = path.join(expectedDirectory, "SKILL.md");
    const definition = yield* resolveCached(lexical);
    if (definition.status === "not-found") {
      return {
        observation:
          placement.mode === "link" && definition.canonicalLocation === canonical
            ? "missing"
            : "conflict",
      };
    }
    if (definition.status !== "found")
      return { observation: definition.status === "wrong-type" ? "conflict" : "unverified" };
    const ino = Option.getOrUndefined(definition.info.ino);
    if (ino === undefined || ino === 0n) return { observation: "unverified" };
    if (
      definition.canonicalPath !== canonical ||
      definition.info.type !== "File" ||
      definition.traversedLeafSymlink
    ) {
      return { observation: "conflict" };
    }
    const currentDefinition = yield* observePlacementPath(canonical);
    if (currentDefinition.kind !== "found") {
      return {
        observation:
          currentDefinition.kind === "missing" && placement.mode === "copy"
            ? "conflict"
            : currentDefinition.kind,
      };
    }
    if (
      currentDefinition.type !== "File" ||
      !sameIdentity(currentDefinition.identity, { dev: definition.info.dev, ino })
    ) {
      return { observation: "conflict" };
    }
    return {
      observation: placement.mode === "link" ? "present" : "unverified",
      definition: { lexical, canonical, stat: { dev: definition.info.dev, ino } },
    };
  });

  const withPlacements = Effect.fn("SkillInventory.withPlacements")(function* (input: {
    readonly payload: SnapshotPayload;
    readonly target: PlacementTarget;
    readonly lineageHints: ReadonlyMap<SkillRowId, CopyLineageHint>;
    readonly stateDirectory: string | null;
    readonly resolveCached: (candidate: string) => Effect.Effect<BoundedPathResolution>;
  }) {
    const { payload, target } = input;
    if (payload.descriptors === null) return payload;
    if (placementStore === undefined) return yield* new SkillInventoryError({ reason: "io-error" });
    const { entries, truncated } = yield* placementStore
      .listPlacementsForCheckout(target)
      .pipe(Effect.mapError(() => new SkillInventoryError({ reason: "io-error" })));
    const parents = yield* observePlacementRoot(target);
    const substantiatedRows = new Map<
      SkillRowId,
      {
        readonly placement: SkillInventoryPlacementSummary;
        readonly copyLineage?: SkillInventoryCopyLineage;
      }
    >();
    const withoutRow: SkillInventoryPlacementSummary[] = [];
    for (const { placement, realizations } of entries) {
      const realization = realizations[0];
      const observed = yield* observePlacement({
        ...input,
        parentIdentities: parents,
        placement,
        realization,
      });
      let copyId =
        observed.definition === undefined
          ? undefined
          : hashId("t3-skill-copy:canonical:v1", observed.definition.canonical);
      const descriptor = copyId === undefined ? undefined : payload.descriptors.get(copyId);
      if (
        observed.definition === undefined ||
        descriptor === undefined ||
        !sameIdentity(observed.definition.stat, descriptor.stat) ||
        !descriptor.aliases.some((alias) => alias.lexicalPath === observed.definition?.lexical)
      ) {
        copyId = undefined;
      }
      const hint = copyId === undefined ? undefined : input.lineageHints.get(copyId);
      const installedCopy = placement.mode === "copy" && observed.definition !== undefined;
      const changed =
        installedCopy &&
        hint !== undefined &&
        (hint.packageId !== placement.packageId ||
          hint.componentId !== placement.componentId ||
          hint.revisionId !== realization?.revisionId);
      const summary: SkillInventoryPlacementSummary = {
        placementId: placement.placementId,
        mode: placement.mode,
        intent: placement.intent,
        observation: changed ? "conflict" : observed.observation,
        desiredRevisionId: placement.revisionId,
        realizedRevisionId:
          observed.definition === undefined ? null : (realization?.revisionId ?? null),
      };
      if (copyId === undefined || substantiatedRows.has(copyId)) {
        withoutRow.push(summary);
        continue;
      }
      substantiatedRows.set(copyId, {
        placement: summary,
        ...(installedCopy && realization !== undefined
          ? {
              copyLineage: {
                packageId: placement.packageId,
                revisionId: realization.revisionId,
                componentId: placement.componentId,
                status: changed ? "changed" : "hint",
              },
            }
          : {}),
      });
    }

    const currentParents = yield* observePlacementRoot(target);
    if (
      typeof parents === "string" || typeof currentParents === "string"
        ? parents !== currentParents
        : parents.some((identity, index) => !sameIdentity(identity, currentParents[index]!))
    ) {
      return yield* new SkillInventoryError({ reason: "snapshot-changed" });
    }
    let spareBytes = payload.spareBytes;
    let placementsTruncated = truncated;
    const rowJsonBytes = [...payload.rowJsonBytes];
    const rows = payload.rows.map((row, index) => {
      const owned = substantiatedRows.get(row.copyId);
      const hint = typeof parents === "string" ? undefined : input.lineageHints.get(row.copyId);
      const copyLineage =
        owned?.copyLineage ??
        (owned === undefined && hint !== undefined
          ? { ...hint, status: "hint" as const }
          : undefined);
      if (owned === undefined && copyLineage === undefined) return row;
      const augmented = {
        ...row,
        ...(owned === undefined ? {} : { placement: owned.placement }),
        ...(copyLineage === undefined ? {} : { copyLineage }),
      };
      const size = jsonByteLength(augmented);
      const addedBytes = size - rowJsonBytes[index]!;
      if (addedBytes > spareBytes) {
        placementsTruncated = true;
        if (owned !== undefined) withoutRow.push(owned.placement);
        return row;
      }
      rowJsonBytes[index] = size;
      spareBytes -= addedBytes;
      return augmented;
    });
    const placements: SkillInventoryPlacementSummary[] = [];
    for (const placement of withoutRow) {
      const bytes = jsonByteLength(placement) + (placements.length === 0 ? 0 : 1);
      if (placements.length >= MAX_NON_ROW_PLACEMENTS || bytes > spareBytes) {
        placementsTruncated = true;
        break;
      }
      placements.push(placement);
      spareBytes -= bytes;
    }
    const fields = { placements, placementsTruncated };
    return {
      ...payload,
      rows,
      rowJsonBytes,
      spareBytes,
      placementInventory: { target, fields, envelopeBytes: jsonByteLength(fields) - 1 },
    } satisfies SnapshotPayload;
  });

  const runEnrichedScanJob = Effect.fn("SkillInventory.runEnrichedScanJob")(function* (
    target: ResolvedTarget,
    includePlacements: boolean,
    subject: InventorySubject,
  ): Effect.fn.Return<SnapshotPayload, SkillInventoryError> {
    const now = yield* Clock.currentTimeMillis;
    let verifiedCheckout: VerifiedCheckout | null = null;
    let checkoutKind: SkillInventoryPage["checkout"] = "environment";
    let displayCwd: string | null = null;
    let heldLexicalCwd: string | null = null;
    if (target.kind === "checkout") {
      verifiedCheckout = yield* resolveVerifiedCheckout(target);
      const { resolved, cwd } = verifiedCheckout;
      if (resolved.kind !== "worktree-missing") {
        subject.logicalRootKey = skillLogicalRootKey({
          scope: resolved.kind,
          projectId: target.projectId,
          checkoutKey: skillProjectCheckoutKey(resolved.kind, cwd),
          rootFamily: "neutral",
        });
      }
      checkoutKind = resolved.kind;
      displayCwd = cwd;
      heldLexicalCwd =
        resolved.kind === "worktree-missing"
          ? target.workspaceRoot
          : (target.worktreePath ?? target.workspaceRoot);
    }
    const pathCache = new Map<
      string,
      Effect.Success<ReturnType<typeof resolveSkillPathAncestry>>
    >();
    const resolveCached = Effect.fnUntraced(function* (candidate: string) {
      const norm = path.resolve(candidate);
      const cached = pathCache.get(norm);
      if (cached !== undefined) return cached.resolved;
      const entry =
        path.basename(norm).toLowerCase() === "skill.md"
          ? yield* provideFsPath(resolveSkillPathAncestry(norm))
          : { resolved: yield* provideFsPath(resolvePathBounded(norm)), ancestry: null };
      pathCache.set(norm, entry);
      return entry.resolved;
    });

    const stateDirRes = Option.isSome(serverConfig)
      ? yield* resolveCached(serverConfig.value.stateDir)
      : null;
    const stateDirectory = stateDirRes?.status === "found" ? stateDirRes.canonicalPath : null;
    const isServerInternal = (p: string) =>
      (stateDirectory !== null && isWithinExactRoot(path, p, stateDirectory)) ||
      isInternalCanonicalPath(p);

    const homeRevision = getHomeRevision(subject.environmentId);
    const held = yield* collectHeldProviders(heldLexicalCwd, displayCwd, now);
    const protectedRes = yield* collectProtectedRoots(displayCwd, held.allProviders, resolveCached);
    let initialTruncated = protectedRes.truncated;

    const home = Option.getOrUndefined(homeDirectory);
    let absentHomePath: string | undefined;
    let placementTarget: PlacementTarget | undefined;
    const supplementalSpecs: Array<{
      readonly directory: string;
      readonly boundary: string;
      readonly provenance: "workspace" | "neutral";
    }> = [];
    const pushSpec = (boundary: string, provenance: "workspace" | "neutral") =>
      supplementalSpecs.push({
        directory: path.join(boundary, ".agents", "skills"),
        boundary,
        provenance,
      });
    if (home !== undefined) {
      const resolvedHome = yield* resolveCached(home);
      if (resolvedHome.status === "not-found") absentHomePath = resolvedHome.canonicalLocation;
      if (resolvedHome.status === "found" && resolvedHome.info.type === "Directory") {
        pushSpec(resolvedHome.canonicalPath, "neutral");
        const ino = Option.getOrUndefined(resolvedHome.info.ino);
        if (
          includePlacements &&
          target.target.kind === "environment" &&
          !resolvedHome.traversedLeafSymlink &&
          ino !== undefined &&
          ino !== 0n &&
          pathWithinByteCap(resolvedHome.canonicalPath) &&
          !isServerInternal(resolvedHome.canonicalPath)
        ) {
          placementTarget = {
            scope: "environment",
            projectId: null,
            checkoutKey: "environment",
            cwd: resolvedHome.canonicalPath,
            identity: { dev: resolvedHome.info.dev, ino },
          };
        }
      }
    }
    if (absentHomePath === undefined) subject.homeRevision = homeRevision;
    if (target.kind === "checkout" && displayCwd !== null && verifiedCheckout !== null) {
      pushSpec(displayCwd, "workspace");
      const { resolved, identity, registration } = verifiedCheckout;
      if (
        includePlacements &&
        registration !== undefined &&
        resolved.kind !== "worktree-missing" &&
        identity.ino !== undefined &&
        identity.ino !== 0n &&
        pathWithinByteCap(displayCwd) &&
        !isServerInternal(displayCwd)
      ) {
        const worktree =
          target.worktreePath === null ? null : yield* resolveCached(target.worktreePath);
        if (
          worktree === null ||
          (worktree.status === "found" &&
            !worktree.traversedLeafSymlink &&
            worktree.canonicalPath === displayCwd)
        ) {
          placementTarget = {
            scope: resolved.kind,
            projectId: target.projectId,
            checkoutKey: skillProjectCheckoutKey(resolved.kind, displayCwd),
            cwd: displayCwd,
            identity: { dev: identity.dev, ino: identity.ino },
          };
        }
      }
      if (target.trackedFolders.length > 0) {
        const tracked = yield* resolveTrackedFolders({
          projectId: target.projectId,
          workspaceRoot: target.workspaceRoot,
          resolvedCheckout: verifiedCheckout.resolved,
          worktreePath: target.worktreePath,
          trackedFolders: target.trackedFolders,
          maxRoots: Math.max(0, MAX_ROOTS - supplementalSpecs.length),
        });
        if (tracked.truncated) initialTruncated = true;
        for (const dir of tracked.directories) pushSpec(dir, "workspace");
      }
    }
    if (supplementalSpecs.length > MAX_ROOTS) initialTruncated = true;
    const placementRoot =
      placementTarget === undefined
        ? undefined
        : path.join(placementTarget.cwd, ".agents", "skills");
    const lineageHints = new Map<SkillRowId, CopyLineageHint>();

    const editCwdCache = new Map<string, string | null | undefined>();
    const editCwdForListing = Effect.fnUntraced(function* (
      source: ProviderListing["source"],
      skill: ServerProviderSkill,
      pinKey: string | null,
    ) {
      if (source.kind === "machine")
        return pinKey !== null && source.s0WinnerPaths.get(pinKey) === skill.path
          ? null
          : undefined;
      if (displayCwd === null || checkoutKind === "worktree-missing" || !source.currentScan)
        return undefined;
      const cacheKey = `${source.cwd}\0${source.scanDirectory}`;
      if (editCwdCache.has(cacheKey)) return editCwdCache.get(cacheKey);
      const snapCwd = yield* resolveCached(source.cwd);
      const scanDir = yield* resolveCached(source.scanDirectory);
      const matched =
        snapCwd.status === "found" &&
        snapCwd.canonicalPath === displayCwd &&
        scanDir.status === "found" &&
        scanDir.canonicalPath === displayCwd &&
        source.scanDirectory === source.cwd &&
        path.resolve(source.cwd) === source.cwd
          ? source.cwd
          : undefined;
      editCwdCache.set(cacheKey, matched);
      return matched;
    });

    const enrichSkill = Effect.fnUntraced(function* (
      listing: ProviderListing,
      skill: ServerProviderSkill,
      pinKey: string | null,
    ): Effect.fn.Return<EnrichedCandidate> {
      const provenanceBase = provenanceFromHeldSkill(skill, displayCwd, home, path);
      const isFile = isAbsoluteLocalSkillPath(skill.path);
      if (provenanceBase === "user" || (provenanceBase === "neutral" && isFile))
        subject.homeRevision = homeRevision;
      if (!isFile) {
        return lexicalCandidate(
          hashId("t3-skill-copy:synthetic:v1", listing.provider.instanceId, skill.path),
          provenanceBase,
          skill.path,
        );
      }
      let lexicalFilePath = path.resolve(skill.path);
      let resolvedFile = yield* resolveCached(lexicalFilePath);
      if (resolvedFile.status === "found" && resolvedFile.info.type === "Directory") {
        lexicalFilePath = path.join(lexicalFilePath, "SKILL.md");
        resolvedFile = yield* resolveCached(lexicalFilePath);
      }
      if (absentHomePath !== undefined) {
        const location = toResolvedRoot(resolvedFile);
        if (location !== null && isWithinExactRoot(path, location.path, absentHomePath))
          subject.homeRevision = homeRevision;
      }
      if (
        resolvedFile.status !== "found" ||
        resolvedFile.info.type !== "File" ||
        !pathWithinByteCap(resolvedFile.canonicalPath)
      ) {
        return lexicalCandidate(
          hashId("t3-skill-copy:lexical:v1", activePromptLexicalCopyId(skill.path)),
          provenanceBase,
          lexicalFilePath,
          resolvedFile.status === "found" && !pathWithinByteCap(resolvedFile.canonicalPath),
        );
      }
      const canonicalPath = resolvedFile.canonicalPath;
      const rootHit = yield* matchProtectedRoot(
        protectedRes.roots,
        lexicalFilePath,
        canonicalPath,
        resolveCached,
      );
      let provenance = provenanceBase;
      if (rootHit.provenance !== undefined) {
        provenance =
          rootHit.matchedClaudeSyncedPlugin &&
          CLAUDE_FAMILY_DRIVERS.has(listing.provider.driver) &&
          skill.managed === "plugin"
            ? "account-synced"
            : strongerProvenance(provenance, rootHit.provenance);
      }
      const protectedByServerState = isServerInternal(canonicalPath);
      if (protectedByServerState) provenance = strongerProvenance(provenance, "managed");
      const rootId = hashId(
        "t3-skill-root:v1",
        displayCwd !== null && isWithinExactRoot(path, canonicalPath, displayCwd)
          ? `workspace:${displayCwd}`
          : `provider:${path.dirname(path.dirname(lexicalFilePath))}`,
      );
      return {
        copyId: hashId("t3-skill-copy:canonical:v1", canonicalPath),
        identityMode: "canonical",
        provenance,
        protectedByServerState,
        canonicalPath,
        stat: { dev: resolvedFile.info.dev, ino: Option.getOrUndefined(resolvedFile.info.ino) },
        alias: {
          aliasId: hashId("t3-skill-alias:v1", rootId, lexicalFilePath),
          rootId,
          lexicalPath: lexicalFilePath,
          ancestry: pathCache.get(lexicalFilePath)?.ancestry ?? null,
          approvedRootPath: null,
          approvedBoundaryPath: null,
        },
        lexicalFilePath,
        editCwd: yield* editCwdForListing(listing.source, skill, pinKey),
        truncated: false,
      };
    });

    const scanSupplementalInto = Effect.fnUntraced(function* (
      drafts: Map<SkillRowId, RowDraft>,
      addAlias: (draft: RowDraft, alias: PrivateAlias) => void,
    ) {
      let suppTruncated = false;
      let enumeratedEntries = 0;
      let aggregateBytesRead = 0;
      const seenRoots = new Set<string>();

      for (const spec of supplementalSpecs.slice(0, MAX_ROOTS)) {
        if (enumeratedEntries >= SKILL_INVENTORY_MAX_DIR_ENTRIES) {
          suppTruncated = true;
          break;
        }
        const resolvedRoot = yield* resolveCached(spec.directory);
        if (resolvedRoot.status === "exhausted") suppTruncated = true;
        if (resolvedRoot.status !== "found" || resolvedRoot.info.type !== "Directory") continue;
        const canonicalRoot = resolvedRoot.canonicalPath;
        if (!pathWithinByteCap(canonicalRoot)) {
          suppTruncated = true;
          continue;
        }
        if (
          !isWithinExactRoot(path, canonicalRoot, spec.boundary) ||
          isServerInternal(canonicalRoot) ||
          seenRoots.has(canonicalRoot)
        )
          continue;
        seenRoots.add(canonicalRoot);

        const rootId = hashId("t3-skill-root:v1", `supplemental:${canonicalRoot}`);
        const visitedDirs = new Set<string>([canonicalRoot]);
        const dirQueue = [{ dirPath: path.resolve(spec.directory), depth: 0 }];

        while (dirQueue.length > 0) {
          const cur = dirQueue.shift()!;
          const remainingCap = SKILL_INVENTORY_MAX_DIR_ENTRIES - enumeratedEntries;
          if (remainingCap <= 0) {
            suppTruncated = true;
            break;
          }
          const readDir = yield* readDirNamesBounded(cur.dirPath, remainingCap);
          if (readDir._tag === "Failure") continue;
          enumeratedEntries += readDir.success.consumed;
          if (!readDir.success.completed) {
            if (
              readDir.success.overflowed ||
              enumeratedEntries >= SKILL_INVENTORY_MAX_DIR_ENTRIES
            ) {
              suppTruncated = true;
              break;
            }
            continue;
          }

          for (const name of readDir.success.names) {
            const entryLexical = path.join(cur.dirPath, name);
            const entry = yield* resolveCached(entryLexical);
            if (entry.status === "exhausted") {
              suppTruncated = true;
              continue;
            }
            if (
              entry.status !== "found" ||
              !isWithinExactRoot(path, entry.canonicalPath, canonicalRoot) ||
              !isWithinExactRoot(path, entry.canonicalPath, spec.boundary) ||
              isServerInternal(entry.canonicalPath)
            ) {
              continue;
            }
            if (entry.info.type === "Directory") {
              if (cur.depth >= MAX_SCAN_DEPTH) suppTruncated = true;
              else if (!visitedDirs.has(entry.canonicalPath)) {
                visitedDirs.add(entry.canonicalPath);
                dirQueue.push({ dirPath: entryLexical, depth: cur.depth + 1 });
              }
              continue;
            }
            if (entry.info.type !== "File" || name.toLowerCase() !== "skill.md") continue;

            const canonicalFile = entry.canonicalPath;
            if (!pathWithinByteCap(canonicalFile) || !pathWithinByteCap(entryLexical)) {
              suppTruncated = true;
              continue;
            }
            const copyId = hashId("t3-skill-copy:canonical:v1", canonicalFile);
            const rootHit = yield* matchProtectedRoot(
              protectedRes.roots,
              entryLexical,
              canonicalFile,
              resolveCached,
            );
            const fileProvenance =
              rootHit.provenance === undefined
                ? spec.provenance
                : strongerProvenance(spec.provenance, rootHit.provenance);
            const alias: PrivateAlias = {
              aliasId: hashId("t3-skill-alias:v1", rootId, entryLexical),
              rootId,
              lexicalPath: entryLexical,
              ancestry: pathCache.get(entryLexical)?.ancestry ?? null,
              approvedRootPath: path.resolve(spec.directory),
              approvedBoundaryPath: spec.boundary,
            };
            const existing = drafts.get(copyId);
            const readLineage =
              spec.directory === placementRoot &&
              cur.depth === 1 &&
              entryLexical === canonicalFile &&
              name === "SKILL.md";
            if (existing !== undefined) {
              existing.provenance = strongerProvenance(existing.provenance, fileProvenance);
              addAlias(existing, alias);
              if (!readLineage) continue;
            }

            const fileStat: FileStatId = {
              dev: entry.info.dev,
              ino: Option.getOrUndefined(entry.info.ino),
            };
            let fallbackName = truncateLabel(path.basename(path.dirname(entryLexical))) ?? "skill";
            let description: string | undefined;
            const remainingBytes = MAX_AGGREGATE_READ_BYTES - aggregateBytesRead;
            if (remainingBytes <= 0) suppTruncated = true;
            else {
              const prefix = yield* readPrefixBounded(
                canonicalFile,
                fileStat,
                Math.min(MAX_PREFIX_BYTES, remainingBytes),
              );
              aggregateBytesRead += prefix.readLength;
              if (prefix.truncatedByBudget) suppTruncated = true;
              if (prefix.bytes !== null) {
                if (readLineage) {
                  const hint = readCopyLineageHint(
                    prefix.bytes,
                    prefix.readLength < Math.min(MAX_PREFIX_BYTES, remainingBytes) &&
                      BigInt(prefix.readLength) === BigInt(entry.info.size),
                  );
                  if (hint !== null) lineageHints.set(copyId, hint);
                }
                if (existing === undefined) {
                  const fm = parseSkillFrontmatter(
                    new TextDecoder("utf-8", { ignoreBOM: true }).decode(prefix.bytes, {
                      stream: true,
                    }),
                  );
                  if (fm.kind === "parsed") {
                    fallbackName = truncateLabel(fm.name ?? "") ?? fallbackName;
                    description = truncateLabel(fm.description ?? "");
                  }
                }
              }
            }
            if (existing !== undefined) continue;
            const draft: RowDraft = {
              copyId,
              identityMode: "canonical",
              kind: "file",
              origin: "supplemental",
              provenance: fileProvenance,
              protectedByServerState: false,
              name: fallbackName,
              description,
              canonicalPath: canonicalFile,
              stat: fileStat,
              aliasesByKey: new Map(),
              observations: [],
              observationsTruncated: false,
              eligibleWinners: [],
            };
            addAlias(draft, alias);
            drafts.set(copyId, draft);
          }
        }
      }
      return suppTruncated;
    });

    const payload = yield* buildInventoryPayload({
      mode: "canonical",
      checkout: checkoutKind,
      grantTier: "enriched",
      pending: false,
      reservePlacementStatus: placementTarget !== undefined,
      verifiedCheckout,
      displayCwd,
      held,
      initialTruncated,
      enrichSkill,
      scanSupplementalInto,
    });
    if (placementTarget === undefined || payload.coverage !== "held") return payload;
    const augmented = yield* withPlacements({
      payload,
      target: placementTarget,
      lineageHints,
      stateDirectory,
      resolveCached,
    });
    if (
      target.kind === "checkout" &&
      (yield* resolveProjectionTarget(target.target)).checkoutBinding !== target.checkoutBinding
    ) {
      return yield* new SkillInventoryError({ reason: "snapshot-changed" });
    }
    return augmented;
  });

  const executeJob = (job: ActiveJob): Effect.Effect<void> =>
    Effect.suspend(() =>
      job.invalidated
        ? Effect.fail(new SkillInventoryError({ reason: "snapshot-changed" }))
        : job.runJob(job.subject),
    ).pipe(
      Effect.flatMap((payload) =>
        Clock.currentTimeMillis.pipe(Effect.flatMap((at) => storeGeneration(job, at, payload))),
      ),
      Effect.exit,
      // A caller can refresh again as soon as the deferred wakes it.
      Effect.ensuring(
        Effect.sync(() => {
          job.state = "done";
          runningJobs.delete(job.key);
        }),
      ),
      Effect.flatMap((exit) =>
        Exit.isSuccess(exit)
          ? Deferred.succeed(job.deferred, exit.value)
          : Deferred.fail(
              job.deferred,
              Option.getOrElse(
                Cause.findErrorOption(exit.cause),
                () => new SkillInventoryError({ reason: "io-error" }),
              ),
            ),
      ),
      Effect.ensuring(Effect.suspend(() => pumpQueue())),
    );

  // Caller must insert `job` into `runningJobs` synchronously before yielding here.
  const forkReservedJob = Effect.fnUntraced(function* (job: ActiveJob) {
    const started = yield* Effect.forkIn(executeJob(job), serviceScope, {
      startImmediately: true,
    }).pipe(Effect.exit);
    if (Exit.isSuccess(started)) return true;
    job.state = "done";
    runningJobs.delete(job.key);
    yield* Deferred.fail(job.deferred, new SkillInventoryError({ reason: "io-error" }));
    return false;
  });

  const pumpQueue = Effect.fn("SkillInventory.pumpQueue")(function* (): Effect.fn.Return<void> {
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        while (runningJobs.size < SKILL_INVENTORY_MAX_RUNNING_JOBS && queuedJobs.size > 0) {
          const next = queuedJobs.entries().next();
          if (next.done) break;
          const [key, job] = next.value;
          queuedJobs.delete(key);
          if (job.waiters <= 0) continue;
          job.state = "running";
          runningJobs.set(key, job);
          yield* forkReservedJob(job);
        }
      }),
    );
  });

  const awaitEnrichedJob = Effect.fn("SkillInventory.awaitEnrichedJob")(function* (
    key: string,
    sessionId: AuthSessionId,
    subject: InventorySubject,
    runJob: ActiveJob["runJob"],
  ): Effect.fn.Return<Option.Option<GenerationEntry>, SkillInventoryError> {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        let job = runningJobs.get(key) ?? queuedJobs.get(key);
        let shouldStart = false;
        if (job !== undefined) {
          // An abandoned job still occupies its slot until it finishes.
          if (job.sessions.size === 0) return Option.none();
          job.sessions.add(sessionId);
          job.waiters += 1;
        } else {
          const canRun = runningJobs.size < SKILL_INVENTORY_MAX_RUNNING_JOBS;
          if (!canRun && queuedJobs.size >= SKILL_INVENTORY_MAX_QUEUED_JOBS) return Option.none();
          job = {
            key,
            deferred: Deferred.makeUnsafe(),
            runJob,
            subject,
            sessions: new Set([sessionId]),
            waiters: 1,
            invalidated: false,
            state: canRun ? "running" : "queued",
          };
          if (canRun) {
            runningJobs.set(key, job);
            shouldStart = true;
          } else {
            queuedJobs.set(key, job);
          }
        }
        const active = job;
        if (shouldStart && !(yield* forkReservedJob(active))) {
          yield* pumpQueue();
          return Option.none();
        }
        return yield* restore(
          Deferred.await(active.deferred).pipe(
            Effect.timeoutOption(Duration.millis(SKILL_INVENTORY_WAIT_MS)),
          ),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              active.waiters = Math.max(0, active.waiters - 1);
              if (active.waiters === 0 && active.state === "queued") queuedJobs.delete(active.key);
            }),
          ),
        );
      }),
    );
  });

  const verifyApprovedReadAliases = Effect.fn("SkillInventory.verifyApprovedReadAliases")(
    function* (descriptor: PrivateDescriptor): Effect.fn.Return<"ok" | AliasFailStatus> {
      if (descriptor.aliases.length === 0) return "missing";
      let bestFailure: AliasFailStatus | undefined;
      const record = (next: AliasFailStatus) => {
        if (bestFailure === undefined || ALIAS_STATUS_RANK[next] > ALIAS_STATUS_RANK[bestFailure])
          bestFailure = next;
      };
      for (const alias of descriptor.aliases) {
        let resolved = yield* provideFsPath(resolvePathBounded(alias.lexicalPath));
        if (
          resolved.status === "found" &&
          resolved.info.type === "Directory" &&
          path.basename(alias.lexicalPath).toLowerCase() !== "skill.md"
        ) {
          resolved = yield* provideFsPath(
            resolvePathBounded(path.join(alias.lexicalPath, "SKILL.md")),
          );
        }
        if (resolved.status === "not-found") record("missing");
        else if (resolved.status !== "found") record("unreadable");
        else if (
          resolved.info.type !== "File" ||
          resolved.canonicalPath !== descriptor.canonicalPath
        )
          record("forbidden");
        else if (!sameFileIdentity(descriptor.stat, resolved.info)) record("changed");
        else if (alias.approvedRootPath !== null) {
          const curRoot =
            alias.approvedBoundaryPath === null
              ? null
              : yield* provideFsPath(resolvePathBounded(alias.approvedRootPath));
          if (
            curRoot === null ||
            curRoot.status !== "found" ||
            curRoot.info.type !== "Directory" ||
            !isWithinExactRoot(path, curRoot.canonicalPath, alias.approvedBoundaryPath!) ||
            !isWithinExactRoot(path, resolved.canonicalPath, curRoot.canonicalPath)
          ) {
            record("forbidden");
          } else return "ok";
        } else return "ok";
      }
      return bestFailure ?? "missing";
    },
  );

  const listInventory: SkillInventory["Service"]["listInventory"] = Effect.fn(
    "SkillInventory.listInventory",
  )(function* (input, context) {
    if (!context.scopes.includes(AuthOrchestrationReadScope))
      return yield* missingScopeError(AuthOrchestrationReadScope);
    const grantTier: SkillGrantTier = context.scopes.includes(AuthFilesystemReadScope)
      ? "enriched"
      : "narrow";
    const includePlacements = grantTier === "enriched" && input.includePlacements === true;
    const limit = input.limit ?? DEFAULT_PAGE_LIMIT;
    const decodedCursor = input.cursor === undefined ? null : decodeCursor(input.cursor);
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_PAGE_LIMIT ||
      (input.refresh === true && input.cursor !== undefined) ||
      (input.cursor !== undefined && decodedCursor === null)
    ) {
      return yield* new SkillInventoryError({ reason: "cursor-invalid" });
    }

    const environmentId = yield* currentEnvironmentId;
    const resolvedTarget = yield* resolveProjectionTarget(input.target);
    const now = yield* Clock.currentTimeMillis;

    if (decodedCursor !== null) {
      const { handle, generation } = yield* resolveAuthorizedHandle(
        decodedCursor.snapshotId,
        environmentId,
        context.sessionId,
        resolvedTarget,
        now,
        grantTier,
      );
      if (handle.checkoutBinding !== resolvedTarget.checkoutBinding)
        return yield* new SkillInventoryError({ reason: "snapshot-changed" });
      if (decodedCursor.offset > generation.payload.rows.length)
        return yield* new SkillInventoryError({ reason: "cursor-invalid" });
      if (handle.includePlacements !== includePlacements)
        return yield* new SkillInventoryError({ reason: "cursor-invalid" });
      if (
        grantTier === "enriched" &&
        generation.payload.descriptors !== null &&
        resolvedTarget.kind === "checkout"
      ) {
        yield* previewSemaphore.withPermits(1)(
          verifyLiveCheckoutForSnapshot(resolvedTarget, generation.payload.verifiedCheckout),
        );
      }
      const placementTarget = generation.payload.placementInventory?.target;
      if (placementTarget?.scope === "environment") {
        yield* previewSemaphore.withPermits(1)(verifyPlacementBoundary(placementTarget));
      }
      return sliceInventoryPage(
        decodedCursor.snapshotId,
        generation.payload,
        decodedCursor.offset,
        limit,
      );
    }

    const respond = Effect.fnUntraced(function* (generation: GenerationEntry, at: number) {
      const snapshotId = yield* mintSessionHandle(
        environmentId,
        context.sessionId,
        resolvedTarget,
        grantTier,
        includePlacements,
        generation,
        at,
      );
      return sliceInventoryPage(snapshotId, generation.payload, 0, limit);
    });
    const respondLexical = Effect.fnUntraced(function* (pending: boolean, at: number) {
      const recordedCwd =
        resolvedTarget.kind === "checkout"
          ? (resolvedTarget.worktreePath ?? resolvedTarget.workspaceRoot)
          : null;
      const payload = yield* buildInventoryPayload({
        mode: "lexical",
        // C-7: narrow/held thread and project requests report checkout:"held"; only { kind:"environment" } reports "environment".
        checkout: resolvedTarget.target.kind === "environment" ? "environment" : "held",
        grantTier,
        pending,
        verifiedCheckout: null,
        displayCwd: recordedCwd,
        held: yield* collectHeldProviders(recordedCwd, null, at),
        initialTruncated: false,
      });
      const completedAt = yield* Clock.currentTimeMillis;
      return yield* respond(
        yield* storeGeneration(context.sessionId, completedAt, payload),
        completedAt,
      );
    });

    if (grantTier === "narrow") return yield* respondLexical(false, now);

    const jobKey = `${environmentId}\0${resolvedTarget.logicalKey}\0${resolvedTarget.checkoutBinding}\0${grantTier}${includePlacements ? "\0placements" : ""}`;
    if (input.refresh !== true) {
      const cached = getCanonicalGeneration(jobKey, now);
      if (cached !== undefined) {
        const placementTarget = cached.payload.placementInventory?.target;
        if (placementTarget !== undefined) {
          yield* previewSemaphore.withPermits(1)(
            placementTarget.scope === "environment"
              ? verifyPlacementBoundary(placementTarget)
              : verifyLiveCheckoutForSnapshot(resolvedTarget, cached.payload.verifiedCheckout),
          );
        }
        const page = yield* respond(cached, now).pipe(
          Effect.catchIf(
            (error) => error.reason === "cursor-expired",
            () => Effect.void,
          ),
        );
        if (page !== undefined) return page;
      }
    }
    const awaited = yield* awaitEnrichedJob(
      jobKey,
      context.sessionId,
      {
        environmentId,
        projectId: resolvedTarget.kind === "checkout" ? resolvedTarget.projectId : null,
        logicalRootKey: null,
        homeRevision: null,
      },
      (subject) => runEnrichedScanJob(resolvedTarget, includePlacements, subject),
    );
    if (Option.isSome(awaited))
      return yield* respond(awaited.value, yield* Clock.currentTimeMillis);
    return yield* respondLexical(true, yield* Clock.currentTimeMillis);
  });

  const readFile: SkillInventory["Service"]["readFile"] = Effect.fn("SkillInventory.readFile")(
    function* (input, context) {
      for (const scope of [AuthOrchestrationReadScope, AuthFilesystemReadScope] as const) {
        if (!context.scopes.includes(scope)) return yield* missingScopeError(scope);
      }
      const environmentId = yield* currentEnvironmentId;
      const resolvedTarget = yield* resolveProjectionTarget(input.target);
      const { handle, generation } = yield* resolveAuthorizedHandle(
        input.snapshotId,
        environmentId,
        context.sessionId,
        resolvedTarget,
        yield* Clock.currentTimeMillis,
      );
      if (
        handle.grantTier === "narrow" ||
        generation.payload.descriptors === null ||
        handle.checkoutBinding !== resolvedTarget.checkoutBinding
      ) {
        return yield* new SkillInventoryError({ reason: "snapshot-changed" });
      }
      const descriptor = generation.payload.descriptors.get(input.copyId);
      if (descriptor === undefined) {
        const row = generation.payload.rows.find((r) => r.copyId === input.copyId);
        return {
          status: row?.kind === "virtual" ? ("virtual" as const) : ("missing" as const),
          copyId: input.copyId,
        };
      }
      const { canonicalPath, stat: expectedStat } = descriptor;

      return yield* previewSemaphore.withPermits(1)(
        Effect.gen(function* (): Effect.fn.Return<SkillReadFileResult, SkillInventoryError> {
          yield* verifyLiveCheckoutForSnapshot(resolvedTarget, generation.payload.verifiedCheckout);
          const aliasCheck = yield* verifyApprovedReadAliases(descriptor);
          if (aliasCheck === "changed")
            return yield* new SkillInventoryError({ reason: "snapshot-changed" });
          if (aliasCheck !== "ok") return { status: aliasCheck, copyId: input.copyId };
          if (
            isInternalCanonicalPath(canonicalPath) ||
            path.basename(canonicalPath).toLowerCase() !== "skill.md"
          ) {
            return { status: "forbidden", copyId: input.copyId };
          }
          const preOpen = yield* fileSystem.lstat(canonicalPath).pipe(Effect.result);
          if (preOpen._tag === "Failure")
            return { status: fsFailureStatus(preOpen.failure.reason._tag), copyId: input.copyId };
          if (preOpen.success.type !== "File") return { status: "forbidden", copyId: input.copyId };
          if (!sameFileIdentity(expectedStat, preOpen.success))
            return yield* new SkillInventoryError({ reason: "snapshot-changed" });

          const identity = mediaIdentityFromFileStatId(expectedStat);
          return yield* Effect.gen(function* () {
            const opened = yield* openMediaFile(canonicalPath, {
              ...(identity === undefined ? {} : { identity }),
              ...(internalPathGuard === undefined ? {} : { guard: internalPathGuard }),
            }).pipe(
              Effect.catchTags({
                MediaFileOpenError: (err) => {
                  const code =
                    err.cause instanceof Error && "code" in err.cause
                      ? (err.cause as { code?: unknown }).code
                      : undefined;
                  if (code === "ENOENT") return Effect.succeed("missing" as const);
                  if (code === "EACCES" || code === "EPERM") {
                    return Effect.succeed("forbidden" as const);
                  }
                  return Effect.succeed("unreadable" as const);
                },
              }),
            );
            if (opened === "missing" || opened === "forbidden" || opened === "unreadable") {
              return { status: opened, copyId: input.copyId };
            }
            if (opened === null) {
              const afterOpen = yield* fileSystem.lstat(canonicalPath).pipe(Effect.result);
              if (afterOpen._tag === "Failure") {
                return {
                  status: fsFailureStatus(afterOpen.failure.reason._tag),
                  copyId: input.copyId,
                };
              }
              if (afterOpen.success.type !== "File" || isInternalCanonicalPath(canonicalPath)) {
                return { status: "forbidden" as const, copyId: input.copyId };
              }
              if (!sameFileIdentity(expectedStat, afterOpen.success)) {
                return yield* new SkillInventoryError({ reason: "snapshot-changed" });
              }
              return { status: "forbidden" as const, copyId: input.copyId };
            }
            if (
              BigInt(expectedStat.dev) !== opened.info.dev ||
              (expectedStat.ino !== undefined && expectedStat.ino !== opened.info.ino)
            ) {
              return yield* new SkillInventoryError({ reason: "snapshot-changed" });
            }
            if (opened.info.size < 0n || opened.info.size > BigInt(Number.MAX_SAFE_INTEGER)) {
              return { status: "unreadable" as const, copyId: input.copyId };
            }
            let fullByteLength = Number(opened.info.size);
            const previewBytes = yield* readMediaHandleBounded(
              canonicalPath,
              opened.handle,
              ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES,
            ).pipe(Effect.orElseSucceed(() => null));
            if (previewBytes === null) {
              return { status: "unreadable" as const, copyId: input.copyId };
            }
            if (
              previewBytes.length === ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES &&
              fullByteLength <= ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES
            ) {
              const afterStat = yield* statMediaFile(canonicalPath, opened).pipe(
                Effect.orElseSucceed(() => opened.info),
              );
              if (afterStat.size > BigInt(fullByteLength)) {
                fullByteLength =
                  afterStat.size > BigInt(Number.MAX_SAFE_INTEGER)
                    ? ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES + 1
                    : Number(afterStat.size);
              }
            }
            const openedStat: FileSystem.File.Info = {
              ...preOpen.success,
              type: "File",
              size: ByteSize.bytes(opened.info.size),
              dev: opened.info.dev,
              ino: Option.some(opened.info.ino),
            };
            const truncated = fullByteLength > ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES;
            const { content, validUtf8 } = decodePreviewBytes(previewBytes, truncated);
            let s0EditContext: SkillS0EditContext | undefined;
            if (!truncated && validUtf8) {
              for (const winner of descriptor.eligibleWinners) {
                const evaluated = yield* activePrompts.evaluateSkillEditContext({
                  instanceId: winner.instanceId,
                  driver: winner.driver,
                  skillName: winner.skillName,
                  cwd: winner.editCwd,
                  file: { file: winner.lexicalFilePath, real: canonicalPath, info: openedStat },
                  bytes: previewBytes,
                });
                if (evaluated !== undefined) {
                  s0EditContext = evaluated;
                  break;
                }
              }
            }
            return {
              status: "found" as const,
              copyId: input.copyId,
              content,
              truncated,
              validUtf8,
              byteLength: Math.max(fullByteLength, previewBytes.length),
              ...(s0EditContext === undefined ? {} : { s0EditContext }),
            };
          }).pipe(Effect.scoped);
        }),
      );
    },
  );

  const makePrivateBinding = (
    handle: SessionHandle,
    expiresAt: number,
    snapshotId: SkillSnapshotId,
  ): SkillInventoryPrivateBinding => {
    const { generationId, sessionId } = handle;
    let alive = true;
    const isCurrent = () => {
      if (!alive) return false;
      const currentGeneration = generations.get(generationId);
      const currentHandle = sessionHandles.get(snapshotId);
      alive =
        currentGeneration !== undefined &&
        currentGeneration.sessions.has(sessionId) &&
        currentHandle === handle &&
        (handle.retainedBy === undefined || handle.retainedBy === binding) &&
        clock.currentTimeMillisUnsafe() < expiresAt;
      return alive;
    };
    const release = () => {
      alive = false;
      if (handle.retainedBy !== binding) return;
      delete handle.retainedBy;
      if (sessionHandles.get(snapshotId) === handle) sessionHandles.delete(snapshotId);
      const generation = generations.get(generationId);
      if (!generation) return;
      for (const h of sessionHandles.values())
        if (h.generationId === generationId && h.sessionId === sessionId) return;
      generation.sessions.delete(sessionId);
      if (generation.sessions.size === 0) deleteGeneration(generationId);
    };
    const binding = { [mutationBinding]: handle, snapshotId, isCurrent, release };
    return binding;
  };

  const readBinding = Effect.fn("SkillInventory.readMutationBinding")(function* (
    context: SkillInventoryRequestContext,
    ref: MutationRef,
  ) {
    const refuse = (reason: SkillMutationBindingError["reason"]) =>
      new SkillMutationBindingError({ reason });
    if (
      !context.scopes.includes(AuthOrchestrationReadScope) ||
      !context.scopes.includes(AuthFilesystemReadScope)
    )
      return yield* refuse("scope-required");
    const environmentId = yield* currentEnvironmentId;
    const now = yield* Clock.currentTimeMillis;
    const handle = sessionHandles.get(ref.snapshotId);
    const generation = handle === undefined ? undefined : generations.get(handle.generationId);
    if (!handle || handle.retainedBy || !generation || now >= generation.expiresAt)
      return yield* refuse("snapshot-expired");
    if (handle.sessionId !== context.sessionId || handle.environmentId !== environmentId)
      return yield* refuse("snapshot-mismatch");
    const { checkout, coverage, descriptors, rows, verifiedCheckout } = generation.payload;
    if (descriptors === null || handle.grantTier !== "enriched")
      return yield* refuse("lexical-evidence");
    if (checkout === "worktree-missing") return yield* refuse("checkout-fallback");
    if (coverage === "partial-truncated") return yield* refuse("truncated-evidence");
    const row = rows.find((row) => row.copyId === ref.copyId);
    if (row === undefined) return yield* refuse("missing-evidence");
    if (row.identityMode === "lexical") return yield* refuse("lexical-evidence");
    if (
      !SKILL_INVENTORY_PROVENANCES.some((tag) => tag === row.provenance) ||
      !SKILL_INVENTORY_STATES.some((tag) => tag === row.state) ||
      !SKILL_INVENTORY_ORIGINS.some((tag) => tag === row.origin)
    )
      return yield* refuse("unknown-tag");
    if (row.protected) return yield* refuse("protected");
    const descriptor = descriptors.get(ref.copyId);
    if (descriptor === undefined || descriptor.stat.ino === undefined)
      return yield* refuse("missing-evidence");
    const aliases = descriptor.aliases.filter((alias) => alias.aliasId === ref.aliasId);
    const dir = path.dirname(descriptor.canonicalPath);
    if (
      aliases.length > 1 ||
      Array.from(descriptors.values()).some(
        (other) => other !== descriptor && path.dirname(other.canonicalPath) === dir,
      )
    )
      return yield* refuse("ambiguous-copy");
    const alias = aliases[0];
    if (
      alias?.ancestry == null ||
      (verifiedCheckout !== null && verifiedCheckout.registration === undefined)
    )
      return yield* refuse("missing-evidence");
    const generationId = generation.generationId;
    const expiresAt = generation.expiresAt;
    const privateBinding = makePrivateBinding(handle, expiresAt, ref.snapshotId);
    return {
      ...alias,
      ancestry: alias.ancestry,
      canonicalPath: descriptor.canonicalPath,
      stat: descriptor.stat,
      logicalTargetKey: handle.logicalTargetKey,
      verifiedCheckout,
      provenance: row.provenance,
      generationId,
      expiresAt,
      isCurrent: privateBinding.isCurrent,
      privateBinding,
    };
  });

  return { listInventory, readFile, releaseSession, [mutationBinding]: readBinding };
});

// Only consumers in the server can request private evidence from the inventory instance.
export const readSkillMutationBinding = Effect.fn("SkillInventory.readSkillMutationBinding")(
  function* (context: SkillInventoryRequestContext, ref: MutationRef) {
    const inventory = yield* SkillInventory;
    if (!(mutationBinding in inventory))
      return yield* new SkillMutationBindingError({ reason: "missing-evidence" });
    return yield* (inventory as Effect.Success<typeof make>)[mutationBinding](context, ref);
  },
);

export const layer = Layer.effect(SkillInventory, make);

export const layerEmpty = Layer.succeed(
  SkillInventory,
  SkillInventory.of({
    listInventory: Effect.fn("SkillInventory.listInventory")(function () {
      return Effect.fail(new SkillInventoryError({ reason: "target-unavailable" }));
    }),
    readFile: Effect.fn("SkillInventory.readFile")(function () {
      return Effect.fail(new SkillInventoryError({ reason: "target-unavailable" }));
    }),
    releaseSession: Effect.fn("SkillInventory.releaseSession")(function () {
      return Effect.void;
    }),
  }),
);
