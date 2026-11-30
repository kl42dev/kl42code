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
  SKILL_INVENTORY_STATES,
  SkillInventoryError,
  activePromptCatalogCopyScope,
  activePromptLexicalCopyId,
  activePromptSkillKey,
  authScopeRequiredResponse,
  isActivePromptProjectScope,
  isProviderSkillListPending,
  isProviderWorkspaceSnapshotCurrent,
  type ActivePromptCatalogCopyScope,
  type AuthEnvironmentScope,
  type AuthSessionId,
  type EnvironmentId,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type SKILL_INVENTORY_DELIVERY_CHANNELS,
  type SKILL_INVENTORY_DISABLED_REASONS,
  type SKILL_INVENTORY_PROVENANCES,
  type ServerProvider,
  type ServerProviderSkill,
  type SkillCursor,
  type SkillInventoryAlias,
  type SkillInventoryInput,
  type SkillInventoryInstanceStatus,
  type SkillInventoryObservation,
  type SkillInventoryPage,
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
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import {
  isWithinExactRoot,
  isWithinResolvedRoot,
  realPathThroughExisting,
} from "../workspace/resolvedPaths.ts";
import {
  makeResolveSkillCheckout,
  makeResolveSkillTrackedFolders,
  resolvePathBounded,
  type BoundedPathResolution,
  type ResolvedSkillCheckout,
} from "../workspace/SkillCheckoutTarget.ts";
import { TaskFolderStore } from "../workspace/TaskFolderStore.ts";
import * as ActivePrompts from "./ActivePrompts.ts";
import { claudeProtectedSkillRoots, parseSkillFrontmatter } from "./Drivers/ClaudeSkills.ts";
import { ProviderInstanceRegistry } from "./ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "./ProviderRegistry.ts";

export const SKILL_INVENTORY_MAX_RUNNING_JOBS = 4;
export const SKILL_INVENTORY_MAX_QUEUED_JOBS = 16;
export const SKILL_INVENTORY_WAIT_MS = 4_000;
export const SKILL_INVENTORY_CACHE_MAX_ENTRIES = 16;
export const SKILL_INVENTORY_CACHE_TTL_MS = 60_000;
const SKILL_INVENTORY_MAX_ROOTS = 64;
const SKILL_INVENTORY_MAX_SCAN_DEPTH = 4;
export const SKILL_INVENTORY_MAX_DIR_ENTRIES = 4_096;
const SKILL_INVENTORY_MAX_HELD_OBSERVATIONS = 4_096;
const SKILL_INVENTORY_MAX_PREFIX_BYTES = 8 * 1024;
const SKILL_INVENTORY_MAX_AGGREGATE_READ_BYTES = 8 * 1024 * 1024;
const SKILL_INVENTORY_MAX_ROWS_PER_SNAPSHOT = 1_024;
const SKILL_INVENTORY_MAX_RETAINED_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const SKILL_INVENTORY_MAX_RETAINED_PATH_BYTES = 4_096;
export const SKILL_INVENTORY_MAX_INSTANCES = 64;
export const SKILL_INVENTORY_MAX_ALIASES_PER_ROW = 16;
export const SKILL_INVENTORY_MAX_OBSERVATIONS_PER_ROW = 8;
const SKILL_INVENTORY_DEFAULT_PAGE_LIMIT = 100;
const SKILL_INVENTORY_MAX_PAGE_LIMIT = 250;
export const SKILL_INVENTORY_MAX_PAGE_REPLY_BYTES = 250 * 1024;

type SkillProvenance = (typeof SKILL_INVENTORY_PROVENANCES)[number];
type SkillOrigin = (typeof SKILL_INVENTORY_ORIGINS)[number];
type SkillDeliveryChannel = (typeof SKILL_INVENTORY_DELIVERY_CHANNELS)[number];
type SkillGrantTier = "narrow" | "enriched";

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

const PROTECTED_PROVENANCES = new Set<SkillProvenance>([
  "built-in",
  "admin",
  "managed",
  "plugin",
  "account-synced",
  "trash",
]);

const PULL_ONLY_DRIVERS = new Set<string>(["omp", "pi"]);
const STORAGE_ONLY_DRIVERS = new Set<string>(["piDurable"]);
const CLAUDE_FAMILY_DRIVERS = new Set<string>(["claudeAgent", "omlx"]);

const COPY_SCOPE_RANK: Readonly<Record<ActivePromptCatalogCopyScope, number>> = {
  personal: 0,
  project: 1,
  system: 2,
  other: 3,
};

const decodeS0SkillName = Schema.decodeUnknownOption(ActivePromptSkillName);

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
  }
>()("t3/provider/SkillInventory") {}

const compareAscii = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const hashId = (...parts: ReadonlyArray<string>): SkillRowId =>
  NodeCrypto.createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32) as SkillRowId;

const canonicalCopyId = (canonicalPath: string): SkillRowId =>
  hashId("t3-skill-copy:canonical:v1", canonicalPath);

const lexicalCopyId = (normalizedLexicalLocator: string): SkillRowId =>
  hashId("t3-skill-copy:lexical:v1", normalizedLexicalLocator);

const syntheticCopyId = (instanceId: ProviderInstanceId, locator: string): SkillRowId =>
  hashId("t3-skill-copy:synthetic:v1", instanceId, locator);

const skillRootId = (rootIdentity: string): SkillRowId => hashId("t3-skill-root:v1", rootIdentity);

const skillAliasId = (rootId: SkillRowId, lexicalPath: string): SkillRowId =>
  hashId("t3-skill-alias:v1", rootId, lexicalPath);

const newSnapshotId = (): SkillSnapshotId =>
  NodeCrypto.randomBytes(16).toString("hex") as SkillSnapshotId;

function encodeInventoryCursor(snapshotId: SkillSnapshotId, offset: number): SkillCursor {
  return Buffer.from(JSON.stringify([1, snapshotId, offset]), "utf8").toString(
    "base64url",
  ) as SkillCursor;
}

function decodeInventoryCursor(
  cursor: string,
): { readonly snapshotId: SkillSnapshotId; readonly offset: number } | null {
  if (!/^[A-Za-z0-9_-]{1,512}$/u.test(cursor)) return null;
  let parsed: unknown;
  try {
    const json = Buffer.from(cursor, "base64url").toString("utf8");
    if (Buffer.from(json, "utf8").toString("base64url") !== cursor) return null;
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) return null;
  const [version, snapshotId, offset] = parsed;
  if (
    version !== 1 ||
    typeof snapshotId !== "string" ||
    !/^[a-f0-9]{32}$/u.test(snapshotId) ||
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  ) {
    return null;
  }
  return { snapshotId: snapshotId as SkillSnapshotId, offset };
}

function missingScopeError(scope: AuthEnvironmentScope): EnvironmentAuthorizationError {
  return new EnvironmentAuthorizationError({
    message: `The authenticated token is missing required scope: ${scope}.`,
    ...authScopeRequiredResponse(scope),
  });
}

function isAbsoluteLocalSkillPath(value: string): boolean {
  return /^(?:\/|[A-Za-z]:[\\/]|\\\\)/u.test(value);
}

function truncateLabel(value: string, maxUnits = 256): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length <= maxUnits) return trimmed;
  let end = maxUnits;
  const last = trimmed.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  const sliced = trimmed.slice(0, end).trimEnd();
  return sliced.length === 0 ? undefined : sliced;
}

function normalizePinKey(nativeName: string): string | null {
  const valid = decodeS0SkillName(nativeName);
  if (Option.isNone(valid)) return null;
  const key = activePromptSkillKey(valid.value);
  return key.length >= 1 && key.length <= 256 ? key : null;
}

function deliveryChannelsForDriver(
  driver: ProviderDriverKind,
): ReadonlyArray<SkillDeliveryChannel> {
  if (STORAGE_ONLY_DRIVERS.has(driver)) return [];
  if (PULL_ONLY_DRIVERS.has(driver)) return ["native", "pull"];
  return ["native", "push"];
}

function strongerProvenance(left: SkillProvenance, right: SkillProvenance): SkillProvenance {
  return PROVENANCE_RANK[left] <= PROVENANCE_RANK[right] ? left : right;
}

function isProtectedProvenance(provenance: SkillProvenance): boolean {
  return PROTECTED_PROVENANCES.has(provenance);
}

function isValidIncompleteUtf8Tail(bytes: Uint8Array, start: number): boolean {
  const len = bytes.length - start;
  if (len <= 0 || len > 3) return false;
  const b0 = bytes[start]!;
  if (b0 >= 0xc2 && b0 <= 0xdf) return len === 1;
  if (b0 >= 0xe0 && b0 <= 0xef) {
    if (len >= 3) return false;
    if (len === 1) return true;
    const b1 = bytes[start + 1]!;
    if (b0 === 0xe0) return b1 >= 0xa0 && b1 <= 0xbf;
    if (b0 === 0xed) return b1 >= 0x80 && b1 <= 0x9f;
    return b1 >= 0x80 && b1 <= 0xbf;
  }
  if (b0 >= 0xf0 && b0 <= 0xf4) {
    if (len >= 4) return false;
    if (len === 1) return true;
    const b1 = bytes[start + 1]!;
    if (b0 === 0xf0 && (b1 < 0x90 || b1 > 0xbf)) return false;
    if (b0 === 0xf4 && (b1 < 0x80 || b1 > 0x8f)) return false;
    if (b0 > 0xf0 && b0 < 0xf4 && (b1 < 0x80 || b1 > 0xbf)) return false;
    if (len === 2) return true;
    const b2 = bytes[start + 2]!;
    return b2 >= 0x80 && b2 <= 0xbf;
  }
  return false;
}

function trimIncompleteTrailingUtf8(bytes: Uint8Array): Uint8Array {
  const maxLookback = Math.min(3, bytes.length);
  for (let back = 1; back <= maxLookback; back += 1) {
    const start = bytes.length - back;
    const b = bytes[start]!;
    if ((b & 0xc0) === 0x80) continue;
    return isValidIncompleteUtf8Tail(bytes, start) ? bytes.subarray(0, start) : bytes;
  }
  return bytes;
}

function decodePreviewBytes(
  bytes: Uint8Array,
  truncated: boolean,
): {
  readonly content: string;
  readonly validUtf8: boolean;
} {
  const shown = truncated ? trimIncompleteTrailingUtf8(bytes) : bytes;
  try {
    const content = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }).decode(shown);
    return { content, validUtf8: true };
  } catch {
    const content = new TextDecoder("utf-8", { ignoreBOM: true }).decode(shown);
    return { content, validUtf8: false };
  }
}

interface FileIdentityStat {
  readonly dev: FileSystem.File.Info["dev"];
  readonly ino: bigint | undefined;
}

function sameFileIdentity(left: FileIdentityStat, right: FileSystem.File.Info): boolean {
  return (
    right.type === "File" && left.dev === right.dev && left.ino === Option.getOrUndefined(right.ino)
  );
}

function pathWithinByteCap(value: string): boolean {
  return Buffer.byteLength(value, "utf8") <= SKILL_INVENTORY_MAX_RETAINED_PATH_BYTES;
}

function resolveCoverage(input: {
  readonly grantTier: SkillGrantTier;
  readonly truncated: boolean;
  readonly pending: boolean;
}): SkillInventoryPage["coverage"] {
  // C-7 precedence: partial-no-fs-read > partial-truncated > partial-pending > held.
  if (input.grantTier === "narrow") return "partial-no-fs-read";
  if (input.truncated) return "partial-truncated";
  if (input.pending) return "partial-pending";
  return "held";
}

interface ResolvedProjectionTarget {
  readonly target: SkillInventoryTarget;
  readonly logicalKey: string;
  readonly checkoutBinding: string;
  readonly isEnvironmentOnly: boolean;
  readonly projectId: ProjectId | null;
  readonly workspaceRoot: string | null;
  readonly worktreePath: string | null;
  readonly recordedCwd: string | null;
  readonly trackedFolders: ReadonlyArray<{ readonly path: string }>;
}

interface PrivateCopyAlias {
  readonly aliasId: SkillRowId;
  readonly rootId: SkillRowId;
  readonly lexicalPath: string;
  readonly rootKind: "supplemental" | "provider";
  readonly approvedRootPath: string | null;
}

interface PrivateWinnerCandidate {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly pinKey: string;
  readonly skill: ServerProviderSkill;
  readonly lexicalFilePath: string;
}

interface PrivateCopyDescriptor {
  readonly copyId: SkillRowId;
  readonly identityMode: "canonical" | "lexical";
  readonly kind: "file" | "virtual";
  readonly origin: SkillOrigin;
  readonly protected: boolean;
  readonly canonicalPath: string | null;
  readonly stat: FileIdentityStat | null;
  readonly aliases: ReadonlyArray<PrivateCopyAlias>;
  readonly eligibleWinners: ReadonlyArray<PrivateWinnerCandidate>;
}

interface InventorySnapshotPayload {
  readonly checkout: SkillInventoryPage["checkout"];
  readonly coverage: SkillInventoryPage["coverage"];
  readonly instances: ReadonlyArray<SkillInventoryInstanceStatus>;
  readonly instancesTruncated: boolean;
  readonly rows: ReadonlyArray<SkillInventoryRow>;
  readonly descriptors: ReadonlyMap<SkillRowId, PrivateCopyDescriptor>;
  readonly verifiedCheckout: ResolvedSkillCheckout | null;
  readonly isPendingHeldOnly: boolean;
}

interface CanonicalCacheEntry {
  readonly completedAt: number;
  readonly payload: InventorySnapshotPayload;
}

interface SessionSnapshotEntry {
  readonly snapshotId: SkillSnapshotId;
  readonly environmentId: EnvironmentId;
  readonly sessionId: AuthSessionId;
  readonly logicalTargetKey: string;
  readonly checkoutBinding: string;
  readonly grantTier: SkillGrantTier;
  readonly createdAt: number;
  readonly payload: InventorySnapshotPayload;
}

interface ProtectedRootDescriptor {
  readonly directory: string;
  readonly real: { readonly path: string; readonly missing: number } | null;
  readonly provenance: SkillProvenance;
}

interface SupplementalRootSpec {
  readonly directory: string;
  readonly provenance: "workspace" | "neutral";
}

interface ActiveJob {
  readonly key: string;
  readonly deferred: Deferred.Deferred<InventorySnapshotPayload, SkillInventoryError>;
  readonly runJob: () => Effect.Effect<InventorySnapshotPayload, SkillInventoryError>;
  waiters: number;
  state: "queued" | "running" | "done";
}

function touchLru<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

function getLru<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key);
  if (value === undefined) return undefined;
  map.delete(key);
  map.set(key, value);
  return value;
}

function sliceInventoryPage(input: {
  readonly snapshotId: SkillSnapshotId;
  readonly payload: InventorySnapshotPayload;
  readonly offset: number;
  readonly limit: number;
}): SkillInventoryPage {
  const { snapshotId, payload, offset, limit } = input;
  const maxRows = Math.min(limit, SKILL_INVENTORY_MAX_PAGE_LIMIT, payload.rows.length - offset);
  const selectedRows: Array<SkillInventoryRow> = [];

  if (maxRows <= 0) {
    return {
      snapshotId,
      checkout: payload.checkout,
      coverage: payload.coverage,
      instances: payload.instances,
      instancesTruncated: payload.instancesTruncated,
      rows: [],
      nextCursor: null,
    };
  }

  for (let i = 0; i < maxRows; i += 1) {
    const candidateRow = payload.rows[offset + i]!;
    const tentativeNextOffset = offset + i + 1;
    const tentativeCursor =
      tentativeNextOffset < payload.rows.length
        ? encodeInventoryCursor(snapshotId, tentativeNextOffset)
        : null;
    selectedRows.push(candidateRow);
    const candidatePage: SkillInventoryPage = {
      snapshotId,
      checkout: payload.checkout,
      coverage: payload.coverage,
      instances: payload.instances,
      instancesTruncated: payload.instancesTruncated,
      rows: selectedRows,
      nextCursor: tentativeCursor,
    };
    const byteSize = Buffer.byteLength(JSON.stringify(candidatePage), "utf8");
    if (byteSize > SKILL_INVENTORY_MAX_PAGE_REPLY_BYTES && selectedRows.length > 1) {
      selectedRows.pop();
      break;
    }
  }

  const nextOffset = offset + selectedRows.length;
  const nextCursor =
    nextOffset < payload.rows.length ? encodeInventoryCursor(snapshotId, nextOffset) : null;

  return {
    snapshotId,
    checkout: payload.checkout,
    coverage: payload.coverage,
    instances: payload.instances,
    instancesTruncated: payload.instancesTruncated,
    rows: selectedRows,
    nextCursor,
  };
}

function classifyManagedRootPath(
  path: Path.Path,
  directory: string,
  kind: "plugin" | "builtIn",
  driver: ProviderDriverKind,
): SkillProvenance {
  const normalized = path.resolve(directory).replaceAll("\\", "/").toLowerCase();
  if (normalized.endsWith("/plugins/synced") || normalized.endsWith("/skills/synced")) {
    return "account-synced";
  }
  if (normalized.endsWith("/skills/.trash")) {
    return "trash";
  }
  if (kind === "plugin") return "plugin";
  return CLAUDE_FAMILY_DRIVERS.has(driver) ? "managed" : "built-in";
}

function provenanceFromHeldSkill(
  skill: ServerProviderSkill,
  cwd: string | null,
  homeDir: string | undefined,
  path: Path.Path,
): SkillProvenance {
  const scope = skill.scope?.trim().toLowerCase();
  if (skill.managed === "builtIn") return "built-in";
  if (skill.managed === "plugin") return "plugin";
  switch (scope) {
    case "system":
    case "bundled":
      return "built-in";
    case "admin":
      return "admin";
    case "managed":
      return "managed";
    case "plugin":
      return "plugin";
    case "account-synced":
      return "account-synced";
    case "trash":
      return "trash";
    case "repo":
    case "repository":
    case "project":
    case "workspace":
    case "local":
      return "workspace";
    case "user":
    case "personal":
    case "global":
      return "user";
    default:
      break;
  }
  if (isAbsoluteLocalSkillPath(skill.path)) {
    const resolvedSkill = path.resolve(skill.path);
    if (cwd !== null && isWithinRoot(path, resolvedSkill, cwd)) return "workspace";
    if (
      homeDir !== undefined &&
      isWithinRoot(path, resolvedSkill, path.join(homeDir, ".agents", "skills"))
    ) {
      return "neutral";
    }
    if (homeDir !== undefined && isWithinRoot(path, resolvedSkill, homeDir)) return "user";
  }
  const catalogScope = activePromptCatalogCopyScope(skill, cwd);
  if (catalogScope === "project") return "workspace";
  if (catalogScope === "system") return "built-in";
  if (catalogScope === "personal") return "user";
  return "neutral";
}

function displayNameForHeldSkill(skill: ServerProviderSkill): string {
  return truncateLabel(skill.displayName ?? "") ?? truncateLabel(skill.name) ?? "skill";
}

function descriptionForHeldSkill(skill: ServerProviderSkill): string | undefined {
  return truncateLabel(skill.shortDescription ?? skill.description ?? "");
}

function estimateInstancesBytes(instances: ReadonlyArray<SkillInventoryInstanceStatus>): number {
  return Buffer.byteLength(JSON.stringify(instances), "utf8");
}

function estimateRowAndDescriptorBytes(
  row: SkillInventoryRow,
  descriptor: PrivateCopyDescriptor,
): number {
  const rowBytes = Buffer.byteLength(JSON.stringify(row), "utf8");
  let privateBytes =
    descriptor.canonicalPath === null ? 0 : Buffer.byteLength(descriptor.canonicalPath, "utf8");
  for (const alias of descriptor.aliases) {
    privateBytes += 64 + Buffer.byteLength(alias.lexicalPath, "utf8");
    if (alias.approvedRootPath !== null) {
      privateBytes += Buffer.byteLength(alias.approvedRootPath, "utf8");
    }
  }
  for (const winner of descriptor.eligibleWinners) {
    privateBytes +=
      96 +
      Buffer.byteLength(winner.lexicalFilePath, "utf8") +
      Buffer.byteLength(winner.skill.path, "utf8") +
      Buffer.byteLength(winner.skill.name, "utf8");
  }
  return rowBytes + privateBytes + 128;
}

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
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry);
  const instanceRegistry = yield* Effect.serviceOption(ProviderInstanceRegistry);
  const activePrompts = yield* ActivePrompts.ActivePrompts;
  const serviceScope = yield* Effect.scope;

  const ignoreMissingPathCase = platform === "darwin" || platform === "win32";
  const resolveCheckout = yield* makeResolveSkillCheckout.pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    Effect.provideService(TaskFolderStore, taskFolderStore),
  );
  const resolveTrackedFolders = yield* makeResolveSkillTrackedFolders.pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    Effect.provideService(TaskFolderStore, taskFolderStore),
  );
  const isInternalPath = Option.isSome(serverConfig)
    ? yield* makeIsServerInternalPath.pipe(
        Effect.provideService(ServerConfig.ServerConfig, serverConfig.value),
      )
    : (_filePath: string) => Effect.succeed(false);

  const provideFsPath = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  // Lazy lookup traced by the enclosing enriched scan job; keeps narrow requests filesystem-free.
  const getStateDirectory = Effect.fnUntraced(function* () {
    if (Option.isNone(serverConfig)) return null;
    const resolved = yield* provideFsPath(resolvePathBounded(serverConfig.value.stateDir));
    return resolved.status === "found" ? resolved.canonicalPath : null;
  });

  const currentEnvironmentId = Option.isSome(serverEnvironment)
    ? serverEnvironment.value.getEnvironmentId
    : Effect.succeed("local-environment" as EnvironmentId);

  const currentSettings = Option.isSome(serverSettings)
    ? serverSettings.value.getSettings.pipe(Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS))
    : Effect.succeed(DEFAULT_SERVER_SETTINGS);

  const canonicalCache = new Map<string, CanonicalCacheEntry>();
  const sessionSnapshots = new Map<SkillSnapshotId, SessionSnapshotEntry>();
  const runningJobs = new Map<string, ActiveJob>();
  const queuedJobs = new Map<string, ActiveJob>();

  const isScratchWorkspaceRoot = (workspaceRoot: string): boolean => {
    if (Option.isNone(serverConfig)) return false;
    const expected = scratchFolderRoot(serverConfig.value.baseDir, path);
    const actual = path.resolve(workspaceRoot);
    return ignoreMissingPathCase
      ? actual.toLowerCase() === expected.toLowerCase()
      : actual === expected;
  };

  /** Resolves thread/project projection identity without touching the filesystem. */
  const resolveProjectionTarget = Effect.fn("SkillInventory.resolveProjectionTarget")(function* (
    target: SkillInventoryTarget,
  ): Effect.fn.Return<ResolvedProjectionTarget, SkillInventoryError> {
    if (target.kind === "environment") {
      return {
        target,
        logicalKey: "environment",
        checkoutBinding: "environment",
        isEnvironmentOnly: true,
        projectId: null,
        workspaceRoot: null,
        worktreePath: null,
        recordedCwd: null,
        trackedFolders: [],
      };
    }

    if (target.kind === "project") {
      const project = yield* projects
        .get(target.projectId)
        .pipe(Effect.mapError(() => new SkillInventoryError({ reason: "target-unavailable" })));
      if (Option.isNone(project) || isScratchWorkspaceRoot(project.value.workspaceRoot)) {
        return yield* new SkillInventoryError({ reason: "target-unavailable" });
      }
      const normalizedRoot = path.resolve(project.value.workspaceRoot);
      return {
        target,
        logicalKey: `project:${target.projectId}`,
        checkoutBinding: `project:${target.projectId}:${normalizedRoot}`,
        isEnvironmentOnly: false,
        projectId: project.value.projectId,
        workspaceRoot: normalizedRoot,
        worktreePath: null,
        recordedCwd: normalizedRoot,
        trackedFolders: project.value.trackedFolders,
      };
    }

    const thread = yield* projections
      .findThread(target.threadId)
      .pipe(Effect.mapError(() => new SkillInventoryError({ reason: "target-unavailable" })));
    if (thread === null || thread.deletedAt !== null) {
      return yield* new SkillInventoryError({ reason: "target-unavailable" });
    }
    const project = yield* projects
      .get(thread.projectId)
      .pipe(Effect.mapError(() => new SkillInventoryError({ reason: "target-unavailable" })));
    if (Option.isNone(project)) {
      return yield* new SkillInventoryError({ reason: "target-unavailable" });
    }
    const normalizedRoot = path.resolve(project.value.workspaceRoot);
    if (isScratchWorkspaceRoot(normalizedRoot)) {
      return {
        target,
        logicalKey: `thread:${target.threadId}`,
        checkoutBinding: `thread:${target.threadId}:scratch:${project.value.projectId}`,
        isEnvironmentOnly: true,
        projectId: null,
        workspaceRoot: null,
        worktreePath: null,
        recordedCwd: null,
        trackedFolders: [],
      };
    }

    const worktreePath = thread.worktreePath;
    const recordedCwd = worktreePath !== null ? worktreePath : normalizedRoot;
    return {
      target,
      logicalKey: `thread:${target.threadId}`,
      checkoutBinding: `thread:${target.threadId}:${project.value.projectId}:${normalizedRoot}:${worktreePath ?? ""}`,
      isEnvironmentOnly: false,
      projectId: project.value.projectId,
      workspaceRoot: normalizedRoot,
      worktreePath,
      recordedCwd,
      trackedFolders: project.value.trackedFolders,
    };
  });

  const filterMachineSkillsForColdTarget = (
    skills: ReadonlyArray<ServerProviderSkill>,
    cwd: string | null,
  ): ReadonlyArray<ServerProviderSkill> => {
    const launchCwd = Option.isSome(serverConfig) ? path.resolve(serverConfig.value.cwd) : null;
    if (cwd === null || launchCwd === null || path.resolve(cwd) === launchCwd) {
      return skills.filter((skill) => !isActivePromptProjectScope(skill.scope));
    }
    const home = Option.getOrUndefined(homeDirectory);
    const resolvedHome = home === undefined ? null : path.resolve(home);
    const personalRoots =
      resolvedHome !== null && isWithinRoot(path, resolvedHome, launchCwd)
        ? [".config/opencode/skills", ".agents/skills", ".claude/skills"].map((folder) =>
            path.join(resolvedHome, folder),
          )
        : [];
    return skills.filter(
      (skill) =>
        !isActivePromptProjectScope(skill.scope) &&
        (skill.scope !== undefined ||
          !isAbsoluteLocalSkillPath(skill.path) ||
          !isWithinRoot(path, path.resolve(skill.path), launchCwd) ||
          personalRoots.some((root) => isWithinRoot(path, path.resolve(skill.path), root))),
    );
  };

  /**
   * Collects held provider observations strictly from in-memory ProviderRegistry state with zero
   * native discovery hooks, zero refreshes, and zero filesystem I/O.
   */
  const collectHeldProviders = Effect.fn("SkillInventory.collectHeldProviders")(function* (input: {
    readonly lexicalCwd: string | null;
    readonly canonicalCwd: string | null;
    readonly now: number;
  }) {
    if (Option.isNone(providerRegistry)) {
      return {
        instances: [] as ReadonlyArray<SkillInventoryInstanceStatus>,
        instancesTruncated: false,
        observationsTruncated: false,
        providerListings: [] as ReadonlyArray<{
          readonly provider: ServerProvider;
          readonly listIndex: number;
          readonly skills: ReadonlyArray<ServerProviderSkill>;
        }>,
      };
    }

    const registry = providerRegistry.value;
    const providers = yield* registry.getProviders;
    const instancesTruncated = providers.length > SKILL_INVENTORY_MAX_INSTANCES;
    const instances: Array<SkillInventoryInstanceStatus> = [];
    const providerListings: Array<{
      readonly provider: ServerProvider;
      readonly listIndex: number;
      readonly skills: ReadonlyArray<ServerProviderSkill>;
    }> = [];

    let totalHeldObservations = 0;
    let observationsTruncated = false;

    for (let listIndex = 0; listIndex < providers.length; listIndex += 1) {
      const provider = providers[listIndex]!;
      let status: SkillInventoryInstanceStatus["status"];
      let selectedSkills: ReadonlyArray<ServerProviderSkill> = [];

      if (!provider.enabled) {
        status = "disabled";
      } else {
        const matchedSnapshot =
          input.lexicalCwd === null && input.canonicalCwd === null
            ? undefined
            : provider.workspaceSnapshots?.find(
                (candidate) =>
                  (input.lexicalCwd !== null && candidate.cwd === input.lexicalCwd) ||
                  (input.canonicalCwd !== null && candidate.cwd === input.canonicalCwd),
              );

        if (matchedSnapshot !== undefined) {
          selectedSkills = matchedSnapshot.skills;
          const inv = yield* registry.workspaceSkillInventory({
            instanceId: provider.instanceId,
            cwd: matchedSnapshot.cwd,
          });
          if (
            inv.outcome === "stale" ||
            provider.status === "error" ||
            !isProviderWorkspaceSnapshotCurrent(matchedSnapshot, input.now) ||
            isProviderSkillListPending(matchedSnapshot)
          ) {
            status = "stale";
          } else {
            status = "held";
          }
        } else {
          const machineInv = yield* registry.workspaceSkillInventory({
            instanceId: provider.instanceId,
            cwd: null,
          });
          const rawMachineSkills =
            machineInv.outcome !== "unsupported" && machineInv.machineSkills !== undefined
              ? machineInv.machineSkills
              : provider.skills;
          selectedSkills = filterMachineSkillsForColdTarget(
            rawMachineSkills,
            input.canonicalCwd ?? input.lexicalCwd,
          );
          const targetCwd = input.canonicalCwd ?? input.lexicalCwd;
          const folderInv =
            targetCwd === null
              ? machineInv
              : yield* registry.workspaceSkillInventory({
                  instanceId: provider.instanceId,
                  cwd: targetCwd,
                });

          if (STORAGE_ONLY_DRIVERS.has(provider.driver) && selectedSkills.length === 0) {
            status = "unsupported";
          } else if (
            !provider.installed ||
            provider.status === "error" ||
            provider.availability === "unavailable"
          ) {
            status = selectedSkills.length > 0 ? "stale" : "unavailable";
          } else if (folderInv.outcome === "failed" || machineInv.outcome === "failed") {
            status = selectedSkills.length > 0 ? "stale" : "unavailable";
          } else if (folderInv.outcome === "stale" || machineInv.outcome === "stale") {
            status = "stale";
          } else if (
            folderInv.outcome === "unsupported" &&
            machineInv.outcome === "unsupported" &&
            selectedSkills.length === 0
          ) {
            status = "unsupported";
          } else {
            status = "held";
          }
        }
      }

      if (instances.length < SKILL_INVENTORY_MAX_INSTANCES) {
        instances.push({
          instanceId: provider.instanceId,
          driver: provider.driver,
          status,
        });
      }

      if (provider.enabled && selectedSkills.length > 0) {
        const remaining = SKILL_INVENTORY_MAX_HELD_OBSERVATIONS - totalHeldObservations;
        if (remaining <= 0) {
          observationsTruncated = true;
        } else if (selectedSkills.length > remaining) {
          providerListings.push({
            provider,
            listIndex,
            skills: selectedSkills.slice(0, remaining),
          });
          totalHeldObservations += remaining;
          observationsTruncated = true;
        } else {
          providerListings.push({
            provider,
            listIndex,
            skills: selectedSkills,
          });
          totalHeldObservations += selectedSkills.length;
        }
      }
    }

    return {
      instances,
      instancesTruncated,
      observationsTruncated,
      providerListings,
    };
  });

  /** Builds a lexical-only held payload with zero filesystem I/O (narrow tier & pending fallback). */
  const buildHeldLexicalPayload = Effect.fn("SkillInventory.buildHeldLexicalPayload")(
    function* (input: {
      readonly target: ResolvedProjectionTarget;
      readonly grantTier: SkillGrantTier;
      readonly pending: boolean;
      readonly now: number;
    }): Effect.fn.Return<InventorySnapshotPayload> {
      const held = yield* collectHeldProviders({
        lexicalCwd: input.target.recordedCwd,
        canonicalCwd: null,
        now: input.now,
      });
      const home = Option.getOrUndefined(homeDirectory);
      let truncated = held.instancesTruncated || held.observationsTruncated;

      interface RowDraft {
        readonly copyId: SkillRowId;
        readonly kind: "file" | "virtual";
        provenance: SkillProvenance;
        name: string;
        description: string | undefined;
        readonly observations: Array<SkillInventoryObservation>;
        observationsTruncated: boolean;
        readonly firstListIndex: number;
        readonly copyScope: ActivePromptCatalogCopyScope;
      }

      const drafts = new Map<SkillRowId, RowDraft>();
      const winnersByPinKey = new Map<
        string,
        Array<{
          readonly copyId: SkillRowId;
          readonly scopeRank: number;
          readonly firstListIndex: number;
        }>
      >();
      const winnerSeenForKey = new Map<string, Set<SkillRowId>>();

      for (const { provider, listIndex, skills } of held.providerListings) {
        const winnerByKey = new Map<string, SkillRowId>();
        const channels = deliveryChannelsForDriver(provider.driver);

        for (let listingOrder = 0; listingOrder < skills.length; listingOrder += 1) {
          const skill = skills[listingOrder]!;
          const isFile = isAbsoluteLocalSkillPath(skill.path);
          const copyId = isFile
            ? lexicalCopyId(activePromptLexicalCopyId(skill.path))
            : syntheticCopyId(provider.instanceId, skill.path);
          const pinKey = normalizePinKey(skill.name);
          const provenance = provenanceFromHeldSkill(skill, input.target.recordedCwd, home, path);

          let resolution: SkillInventoryObservation["resolution"];
          let shadowedByCopyId: SkillRowId | undefined;
          let disabledReason: (typeof SKILL_INVENTORY_DISABLED_REASONS)[number] | undefined;

          if (!skill.enabled) {
            resolution = "disabled";
            disabledReason = "provider-disabled";
          } else if (pinKey === null) {
            resolution = "none";
          } else {
            const existingWinner = winnerByKey.get(pinKey);
            if (existingWinner === undefined) {
              winnerByKey.set(pinKey, copyId);
              resolution = "winner";
            } else if (existingWinner === copyId) {
              resolution = "winner";
            } else {
              resolution = "shadowed";
              shadowedByCopyId = existingWinner;
            }
          }

          const nativeName = truncateLabel(skill.name) ?? "skill";
          const obs: SkillInventoryObservation = {
            instanceId: provider.instanceId,
            driver: provider.driver,
            nativeName,
            pinKey,
            enabled: skill.enabled,
            observationKind: isFile ? "native" : "synthetic",
            provenance,
            ...(disabledReason === undefined ? {} : { disabledReason }),
            deliveryChannels: channels,
            ...(skill.userInvocable === undefined ? {} : { userInvocable: skill.userInvocable }),
            ...(skill.userInvocationOnly === undefined
              ? {}
              : { userInvocationOnly: skill.userInvocationOnly }),
            listingOrder,
            resolution,
            ...(shadowedByCopyId === undefined ? {} : { shadowedByCopyId }),
          };

          let draft = drafts.get(copyId);
          if (draft === undefined) {
            const copyScope = activePromptCatalogCopyScope(skill, input.target.recordedCwd);
            draft = {
              copyId,
              kind: isFile ? "file" : "virtual",
              provenance,
              name: displayNameForHeldSkill(skill),
              description: descriptionForHeldSkill(skill),
              observations: [obs],
              observationsTruncated: false,
              firstListIndex: listIndex,
              copyScope,
            };
            drafts.set(copyId, draft);
          } else {
            draft.provenance = strongerProvenance(draft.provenance, provenance);
            if (draft.description === undefined) {
              draft.description = descriptionForHeldSkill(skill);
            }
            if (draft.observations.length < SKILL_INVENTORY_MAX_OBSERVATIONS_PER_ROW) {
              draft.observations.push(obs);
            } else {
              draft.observationsTruncated = true;
              truncated = true;
            }
          }

          if (isFile && resolution === "winner" && pinKey !== null) {
            let seen = winnerSeenForKey.get(pinKey);
            if (seen === undefined) {
              seen = new Set();
              winnerSeenForKey.set(pinKey, seen);
            }
            if (!seen.has(copyId)) {
              seen.add(copyId);
              const list = winnersByPinKey.get(pinKey) ?? [];
              list.push({
                copyId,
                scopeRank: COPY_SCOPE_RANK[draft.copyScope],
                firstListIndex: draft.firstListIndex,
              });
              winnersByPinKey.set(pinKey, list);
            }
          }
        }
      }

      const foreignRanks = new Map<string, number>();
      for (const [pinKey, candidates] of winnersByPinKey) {
        candidates.sort(
          (a, b) =>
            a.scopeRank - b.scopeRank ||
            a.firstListIndex - b.firstListIndex ||
            compareAscii(a.copyId, b.copyId),
        );
        candidates.forEach((candidate, index) => {
          foreignRanks.set(`${pinKey}\0${candidate.copyId}`, index);
        });
      }

      const sortedDrafts = [...drafts.values()].sort((a, b) => compareAscii(a.copyId, b.copyId));
      const rows: Array<SkillInventoryRow> = [];
      const descriptors = new Map<SkillRowId, PrivateCopyDescriptor>();
      let retainedBytes = estimateInstancesBytes(held.instances);

      for (const draft of sortedDrafts) {
        if (rows.length >= SKILL_INVENTORY_MAX_ROWS_PER_SNAPSHOT) {
          truncated = true;
          break;
        }
        const observations = draft.observations.map((obs): SkillInventoryObservation => {
          if (draft.kind !== "file" || obs.resolution !== "winner" || obs.pinKey === null) {
            return obs;
          }
          const rank = foreignRanks.get(`${obs.pinKey}\0${draft.copyId}`);
          return rank === undefined ? obs : { ...obs, foreignRank: rank };
        });
        const row: SkillInventoryRow = {
          copyId: draft.copyId,
          identityMode: "lexical",
          kind: draft.kind,
          origin: SKILL_INVENTORY_ORIGINS[0],
          state: SKILL_INVENTORY_STATES[0],
          provenance: draft.provenance,
          name: draft.name,
          ...(draft.description === undefined ? {} : { description: draft.description }),
          protected: isProtectedProvenance(draft.provenance),
          aliases: [],
          aliasesTruncated: false,
          observations,
          observationsTruncated: draft.observationsTruncated,
        };
        const descriptor: PrivateCopyDescriptor = {
          copyId: draft.copyId,
          identityMode: "lexical",
          kind: draft.kind,
          origin: SKILL_INVENTORY_ORIGINS[0],
          protected: row.protected,
          canonicalPath: null,
          stat: null,
          aliases: [],
          eligibleWinners: [],
        };
        const entryBytes = estimateRowAndDescriptorBytes(row, descriptor);
        if (retainedBytes + entryBytes > SKILL_INVENTORY_MAX_RETAINED_SNAPSHOT_BYTES) {
          truncated = true;
          break;
        }
        retainedBytes += entryBytes;
        rows.push(row);
        descriptors.set(row.copyId, descriptor);
      }

      const checkout: SkillInventoryPage["checkout"] = input.target.isEnvironmentOnly
        ? "environment"
        : "held";

      return {
        checkout,
        coverage: resolveCoverage({
          grantTier: input.grantTier,
          truncated,
          pending: input.pending,
        }),
        instances: held.instances,
        instancesTruncated: held.instancesTruncated,
        rows,
        descriptors,
        verifiedCheckout: null,
        isPendingHeldOnly: input.pending,
      };
    },
  );

  const collectProtectedRoots = Effect.fn("SkillInventory.collectProtectedRoots")(function* (
    cwd: string | null,
    providers: ReadonlyArray<ServerProvider>,
  ): Effect.fn.Return<ReadonlyArray<ProtectedRootDescriptor>> {
    const rawRoots: Array<{ readonly directory: string; readonly provenance: SkillProvenance }> =
      [];
    const seen = new Set<string>();
    const addRoot = (directory: string, provenance: SkillProvenance) => {
      const normalized = path.resolve(directory);
      const key = `${normalized}\0${provenance}`;
      if (seen.has(key)) return;
      seen.add(key);
      rawRoots.push({ directory: normalized, provenance });
    };

    const settings = yield* currentSettings;
    const home = Option.getOrUndefined(homeDirectory);
    const inHome = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      home === undefined
        ? effect
        : effect.pipe(Effect.provideService(HostProcess.HomeDirectory, home));

    for (const provider of providers) {
      if (!CLAUDE_FAMILY_DRIVERS.has(provider.driver)) continue;
      const entry = settings.providerInstances[provider.instanceId];
      const homePath = (entry?.config as { readonly homePath?: unknown } | undefined)?.homePath;
      const env = yield* inHome(
        mergeProviderInstanceEnvironment(entry?.environment, hostEnvironment),
      );
      const claudeRoots = yield* inHome(
        claudeProtectedSkillRoots(
          { homePath: typeof homePath === "string" ? homePath : "" },
          cwd,
          env,
        ),
      ).pipe(Effect.provideService(Path.Path, path));
      for (const root of claudeRoots) {
        addRoot(root.directory, root.provenance);
      }
    }

    if (Option.isSome(instanceRegistry)) {
      const liveInstances = yield* instanceRegistry.value.listInstances;
      for (const instance of liveInstances) {
        if (instance.managedSkillRoots === undefined) continue;
        const roots = yield* instance.managedSkillRoots(cwd).pipe(Effect.orElseSucceed(() => []));
        for (const root of roots) {
          addRoot(
            root.directory,
            classifyManagedRootPath(path, root.directory, root.kind, instance.driverKind),
          );
        }
      }
    }

    // Sort strongest precedence first so more-specific or higher-rank roots match cleanly.
    const resolved = yield* Effect.forEach(
      rawRoots.slice(0, SKILL_INVENTORY_MAX_ROOTS * 4),
      (root) =>
        realPathThroughExisting(path, root.directory).pipe(
          Effect.map((real): ProtectedRootDescriptor => ({ ...root, real })),
        ),
      { concurrency: 8 },
    );
    return resolved;
  });

  // Traced by the enclosing canonical scan job.
  const matchProtectedRoot = Effect.fnUntraced(function* (
    roots: ReadonlyArray<ProtectedRootDescriptor>,
    lexicalFile: string,
    canonicalFile: string,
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
        const prefix = lexical.split(path.sep).slice(0, root.directory.split(path.sep).length);
        const alias = yield* realPathThroughExisting(path, prefix.join(path.sep));
        if (alias !== null && isWithinResolvedRoot(path, alias, root.real, ignoreMissingPathCase)) {
          hits = true;
        }
      }

      if (!hits) continue;

      const rootNormalized = root.directory.replaceAll("\\", "/").toLowerCase();
      if (root.provenance === "account-synced" && rootNormalized.endsWith("/plugins/synced")) {
        matchedClaudeSyncedPlugin = true;
      }

      const depth = root.directory.split(path.sep).length;
      if (matched === undefined) {
        matched = root.provenance;
        matchedDepth = depth;
      } else if (
        // A more specific nested root like `plugins/synced` overrides a parent `CLAUDE_CODE_PLUGIN_CACHE_DIR` `plugins` root.
        root.provenance === "account-synced" &&
        matched === "plugin" &&
        depth > matchedDepth
      ) {
        matched = root.provenance;
        matchedDepth = depth;
      } else if (
        !(matched === "account-synced" && root.provenance === "plugin" && matchedDepth > depth)
      ) {
        const next = strongerProvenance(matched, root.provenance);
        if (next !== matched) {
          matched = next;
          matchedDepth = depth;
        }
      }
    }

    return { provenance: matched, matchedClaudeSyncedPlugin };
  });

  const readPrefixBounded = Effect.fn("SkillInventory.readPrefixBounded")(function* (
    canonicalPath: string,
    maxBytes: number,
  ): Effect.fn.Return<{ readonly bytes: Uint8Array; readonly readLength: number } | null> {
    if (maxBytes <= 0) return null;
    const result = yield* Effect.gen(function* () {
      const handle = yield* fileSystem.open(canonicalPath, { flag: "r" });
      const stat = yield* handle.stat;
      if (stat.type !== "File") return null;
      const toRead = Math.min(
        maxBytes,
        SKILL_INVENTORY_MAX_PREFIX_BYTES,
        stat.size > BigInt(SKILL_INVENTORY_MAX_PREFIX_BYTES)
          ? SKILL_INVENTORY_MAX_PREFIX_BYTES
          : Number(stat.size),
      );
      if (toRead <= 0) return { bytes: new Uint8Array(0), readLength: 0 };
      const buffer = new Uint8Array(toRead);
      let offset = 0;
      while (offset < toRead) {
        const n = yield* handle.read(buffer.subarray(offset));
        if (n === 0) break;
        offset += n;
      }
      return { bytes: buffer.subarray(0, offset), readLength: offset };
    }).pipe(Effect.scoped, Effect.result);
    return result._tag === "Success" ? result.success : null;
  });

  /** Runs inside the server-wide worker queue; owns checkout resolution and bounded supplemental I/O. */
  const runEnrichedScanJob = Effect.fn("SkillInventory.runEnrichedScanJob")(function* (
    target: ResolvedProjectionTarget,
  ): Effect.fn.Return<InventorySnapshotPayload, SkillInventoryError> {
    const now = yield* Clock.currentTimeMillis;

    let verifiedCheckout: ResolvedSkillCheckout | null = null;
    let checkoutKind: SkillInventoryPage["checkout"] = "environment";
    let displayCwd: string | null = null;
    let heldLexicalCwd: string | null = target.recordedCwd;

    if (!target.isEnvironmentOnly) {
      if (target.projectId === null || target.workspaceRoot === null) {
        return yield* new SkillInventoryError({ reason: "target-unavailable" });
      }
      const resolved = yield* resolveCheckout({
        projectId: target.projectId,
        workspaceRoot: target.workspaceRoot,
        worktreePath: target.worktreePath,
      }).pipe(Effect.mapError(() => new SkillInventoryError({ reason: "target-unavailable" })));
      verifiedCheckout = resolved;
      checkoutKind = resolved.kind;
      displayCwd = resolved.kind === "worktree-missing" ? resolved.registeredCwd : resolved.cwd;
      heldLexicalCwd =
        resolved.kind === "worktree-missing" ? target.workspaceRoot : target.recordedCwd;
    }

    const stateDirectory = yield* getStateDirectory();
    const held = yield* collectHeldProviders({
      lexicalCwd: heldLexicalCwd,
      canonicalCwd: displayCwd,
      now,
    });

    let truncated = held.instancesTruncated || held.observationsTruncated;

    // Per-job canonicalization memo; traced by the enclosing enriched scan job.
    const pathCache = new Map<string, BoundedPathResolution>();
    const resolveCached = Effect.fnUntraced(function* (candidate: string) {
      const normalized = path.resolve(candidate);
      const cached = pathCache.get(normalized);
      if (cached !== undefined) return cached;
      const resolved = yield* provideFsPath(resolvePathBounded(normalized));
      pathCache.set(normalized, resolved);
      return resolved;
    });

    const allProviders = Option.isSome(providerRegistry)
      ? yield* providerRegistry.value.getProviders
      : [];
    const protectedRoots = yield* collectProtectedRoots(displayCwd, allProviders);

    const supplementalSpecs: Array<SupplementalRootSpec> = [];
    const home = Option.getOrUndefined(homeDirectory);
    if (home !== undefined) {
      supplementalSpecs.push({
        directory: path.join(home, ".agents", "skills"),
        provenance: "neutral",
      });
    }
    if (
      !target.isEnvironmentOnly &&
      displayCwd !== null &&
      target.projectId !== null &&
      target.workspaceRoot !== null &&
      verifiedCheckout !== null
    ) {
      supplementalSpecs.push({
        directory: path.join(displayCwd, ".agents", "skills"),
        provenance: "workspace",
      });
      const trackedBudget = Math.max(0, SKILL_INVENTORY_MAX_ROOTS - supplementalSpecs.length);
      const tracked = yield* resolveTrackedFolders({
        projectId: target.projectId,
        workspaceRoot: target.workspaceRoot,
        resolvedCheckout: verifiedCheckout,
        worktreePath: target.worktreePath,
        trackedFolders: target.trackedFolders,
        maxRoots: trackedBudget,
      });
      if (tracked.truncated) truncated = true;
      for (const dir of tracked.directories) {
        supplementalSpecs.push({
          directory: path.join(dir, ".agents", "skills"),
          provenance: "workspace",
        });
      }
    }

    if (supplementalSpecs.length > SKILL_INVENTORY_MAX_ROOTS) {
      truncated = true;
    }

    interface EnrichedRowDraft {
      readonly copyId: SkillRowId;
      readonly identityMode: "canonical" | "lexical";
      readonly kind: "file" | "virtual";
      origin: SkillOrigin;
      provenance: SkillProvenance;
      protectedByServerState: boolean;
      name: string;
      description: string | undefined;
      readonly canonicalPath: string | null;
      readonly stat: FileIdentityStat | null;
      readonly aliasesByKey: Map<string, PrivateCopyAlias>;
      aliasesTruncated: boolean;
      readonly observations: Array<SkillInventoryObservation>;
      observationsTruncated: boolean;
      readonly eligibleWinners: Array<PrivateWinnerCandidate>;
      firstListIndex: number;
      copyScope: ActivePromptCatalogCopyScope;
    }

    const drafts = new Map<SkillRowId, EnrichedRowDraft>();
    const winnersByPinKey = new Map<
      string,
      Array<{
        readonly copyId: SkillRowId;
        readonly scopeRank: number;
        readonly firstListIndex: number;
      }>
    >();
    const winnerSeenForKey = new Map<string, Set<SkillRowId>>();

    const addAliasToDraft = (draft: EnrichedRowDraft, alias: PrivateCopyAlias) => {
      if (!pathWithinByteCap(alias.lexicalPath)) {
        truncated = true;
        return;
      }
      if (alias.approvedRootPath !== null && !pathWithinByteCap(alias.approvedRootPath)) {
        truncated = true;
        return;
      }
      const key = `${alias.rootId}\0${alias.aliasId}`;
      if (draft.aliasesByKey.has(key)) return;
      draft.aliasesByKey.set(key, alias);
    };

    // 1. Ingest held provider observations with bounded canonicalization.
    for (const { provider, listIndex, skills } of held.providerListings) {
      const winnerByKey = new Map<string, SkillRowId>();
      const channels = deliveryChannelsForDriver(provider.driver);

      for (let listingOrder = 0; listingOrder < skills.length; listingOrder += 1) {
        const skill = skills[listingOrder]!;
        const isFile = isAbsoluteLocalSkillPath(skill.path);
        const pinKey = normalizePinKey(skill.name);

        let copyId: SkillRowId;
        let identityMode: "canonical" | "lexical" = "lexical";
        let canonicalPath: string | null = null;
        let fileStat: FileIdentityStat | null = null;
        let lexicalFilePath = skill.path;
        let provenance = provenanceFromHeldSkill(skill, displayCwd, home, path);
        let protectedByServerState = false;
        let aliasToAdd: PrivateCopyAlias | null = null;

        if (!isFile) {
          copyId = syntheticCopyId(provider.instanceId, skill.path);
        } else {
          const normalizedLocator = path.resolve(skill.path);
          const resolvedInitial = yield* resolveCached(normalizedLocator);
          let resolvedFile = resolvedInitial;
          lexicalFilePath = normalizedLocator;

          if (resolvedInitial.status === "found" && resolvedInitial.info.type === "Directory") {
            lexicalFilePath = path.join(normalizedLocator, "SKILL.md");
            resolvedFile = yield* resolveCached(lexicalFilePath);
          }

          if (
            resolvedFile.status === "found" &&
            resolvedFile.info.type === "File" &&
            pathWithinByteCap(resolvedFile.canonicalPath)
          ) {
            identityMode = "canonical";
            canonicalPath = resolvedFile.canonicalPath;
            fileStat = {
              dev: resolvedFile.info.dev,
              ino: Option.getOrUndefined(resolvedFile.info.ino),
            };
            copyId = canonicalCopyId(canonicalPath);

            const rootHit = yield* matchProtectedRoot(
              protectedRoots,
              lexicalFilePath,
              canonicalPath,
            );
            if (rootHit.provenance !== undefined) {
              if (
                rootHit.matchedClaudeSyncedPlugin &&
                CLAUDE_FAMILY_DRIVERS.has(provider.driver) &&
                skill.managed === "plugin"
              ) {
                // C-7: Claude plugins/synced carries legacy managed:"plugin" but is S1 "account-synced".
                provenance = "account-synced";
              } else {
                provenance = strongerProvenance(provenance, rootHit.provenance);
              }
            }

            if (
              (stateDirectory !== null && isWithinExactRoot(path, canonicalPath, stateDirectory)) ||
              (yield* isInternalPath(canonicalPath))
            ) {
              protectedByServerState = true;
              provenance = strongerProvenance(provenance, "managed");
            }

            const rootOwnerIdentity =
              displayCwd !== null && isWithinExactRoot(path, canonicalPath, displayCwd)
                ? `workspace:${displayCwd}`
                : `provider:${path.dirname(path.dirname(lexicalFilePath))}`;
            const rootId = skillRootId(rootOwnerIdentity);
            aliasToAdd = {
              aliasId: skillAliasId(rootId, lexicalFilePath),
              rootId,
              lexicalPath: lexicalFilePath,
              rootKind: "provider",
              approvedRootPath: null,
            };
          } else {
            if (resolvedFile.status === "found" && !pathWithinByteCap(resolvedFile.canonicalPath)) {
              truncated = true;
            }
            copyId = lexicalCopyId(activePromptLexicalCopyId(skill.path));
          }
        }

        let resolution: SkillInventoryObservation["resolution"];
        let shadowedByCopyId: SkillRowId | undefined;
        let disabledReason: (typeof SKILL_INVENTORY_DISABLED_REASONS)[number] | undefined;

        if (!skill.enabled) {
          resolution = "disabled";
          disabledReason = "provider-disabled";
        } else if (pinKey === null) {
          resolution = "none";
        } else {
          const existingWinner = winnerByKey.get(pinKey);
          if (existingWinner === undefined) {
            winnerByKey.set(pinKey, copyId);
            resolution = "winner";
          } else if (existingWinner === copyId) {
            resolution = "winner";
          } else {
            resolution = "shadowed";
            shadowedByCopyId = existingWinner;
          }
        }

        const nativeName = truncateLabel(skill.name) ?? "skill";
        const obs: SkillInventoryObservation = {
          instanceId: provider.instanceId,
          driver: provider.driver,
          nativeName,
          pinKey,
          enabled: skill.enabled,
          observationKind: isFile ? "native" : "synthetic",
          provenance,
          ...(disabledReason === undefined ? {} : { disabledReason }),
          deliveryChannels: channels,
          ...(skill.userInvocable === undefined ? {} : { userInvocable: skill.userInvocable }),
          ...(skill.userInvocationOnly === undefined
            ? {}
            : { userInvocationOnly: skill.userInvocationOnly }),
          listingOrder,
          resolution,
          ...(shadowedByCopyId === undefined ? {} : { shadowedByCopyId }),
        };

        let observationRetained = false;
        let draft = drafts.get(copyId);
        if (draft === undefined) {
          const copyScope = activePromptCatalogCopyScope(skill, displayCwd);
          draft = {
            copyId,
            identityMode,
            kind: isFile ? "file" : "virtual",
            origin: "provider",
            provenance,
            protectedByServerState,
            name: displayNameForHeldSkill(skill),
            description: descriptionForHeldSkill(skill),
            canonicalPath,
            stat: fileStat,
            aliasesByKey: new Map(),
            aliasesTruncated: false,
            observations: [obs],
            observationsTruncated: false,
            eligibleWinners: [],
            firstListIndex: listIndex,
            copyScope,
          };
          drafts.set(copyId, draft);
          observationRetained = true;
        } else {
          draft.origin = "provider";
          draft.provenance = strongerProvenance(draft.provenance, provenance);
          draft.protectedByServerState ||= protectedByServerState;
          if (draft.description === undefined) {
            draft.description = descriptionForHeldSkill(skill);
          }
          if (draft.observations.length < SKILL_INVENTORY_MAX_OBSERVATIONS_PER_ROW) {
            draft.observations.push(obs);
            observationRetained = true;
          } else {
            draft.observationsTruncated = true;
            truncated = true;
          }
        }

        if (aliasToAdd !== null) {
          addAliasToDraft(draft, aliasToAdd);
        }

        if (
          observationRetained &&
          isFile &&
          identityMode === "canonical" &&
          resolution === "winner" &&
          pinKey !== null &&
          !draft.eligibleWinners.some(
            (existing) => existing.instanceId === provider.instanceId && existing.pinKey === pinKey,
          )
        ) {
          draft.eligibleWinners.push({
            instanceId: provider.instanceId,
            driver: provider.driver,
            pinKey,
            skill,
            lexicalFilePath,
          });
        }

        if (isFile && resolution === "winner" && pinKey !== null) {
          let seen = winnerSeenForKey.get(pinKey);
          if (seen === undefined) {
            seen = new Set();
            winnerSeenForKey.set(pinKey, seen);
          }
          if (!seen.has(copyId)) {
            seen.add(copyId);
            const list = winnersByPinKey.get(pinKey) ?? [];
            list.push({
              copyId,
              scopeRank: COPY_SCOPE_RANK[draft.copyScope],
              firstListIndex: draft.firstListIndex,
            });
            winnersByPinKey.set(pinKey, list);
          }
        }
      }
    }

    // 2. Bounded streaming traversal of supplemental `.agents/skills` roots only.
    let enumeratedEntries = 0;
    let aggregateBytesRead = 0;
    const seenSupplementalCanonicalRoots = new Set<string>();
    const boundedSupplementalRoots = supplementalSpecs.slice(0, SKILL_INVENTORY_MAX_ROOTS);

    for (const rootSpec of boundedSupplementalRoots) {
      if (enumeratedEntries >= SKILL_INVENTORY_MAX_DIR_ENTRIES) {
        truncated = true;
        break;
      }

      const resolvedRoot = yield* resolveCached(rootSpec.directory);
      if (resolvedRoot.status === "not-found") continue;
      if (resolvedRoot.status !== "found" || resolvedRoot.info.type !== "Directory") {
        if (resolvedRoot.status === "exhausted") truncated = true;
        continue;
      }
      const canonicalRoot = resolvedRoot.canonicalPath;
      if (!pathWithinByteCap(canonicalRoot)) {
        truncated = true;
        continue;
      }
      if (seenSupplementalCanonicalRoots.has(canonicalRoot)) continue;
      seenSupplementalCanonicalRoots.add(canonicalRoot);

      const rootId = skillRootId(`supplemental:${canonicalRoot}`);
      const visitedDirs = new Set<string>([canonicalRoot]);
      const dirQueue: Array<{ readonly dirPath: string; readonly depth: number }> = [
        { dirPath: path.resolve(rootSpec.directory), depth: 0 },
      ];

      while (dirQueue.length > 0) {
        const currentDir = dirQueue.shift()!;
        const remainingEntryCap = SKILL_INVENTORY_MAX_DIR_ENTRIES - enumeratedEntries;
        if (remainingEntryCap <= 0) {
          truncated = true;
          break;
        }

        const readDirResult = yield* Effect.acquireUseRelease(
          Effect.tryPromise({
            try: () => NodeFSP.opendir(currentDir.dirPath),
            catch: () => new SkillInventoryError({ reason: "io-error" }),
          }),
          (dir) =>
            Effect.tryPromise({
              try: async () => {
                const names: Array<string> = [];
                let count = 0;
                while (true) {
                  const entry = await dir.read();
                  if (entry === null) break;
                  count += 1;
                  if (count > remainingEntryCap) {
                    // Discard this directory's partial entries when it cannot complete within cap.
                    return {
                      completed: false as const,
                      consumed: remainingEntryCap,
                      names: [] as ReadonlyArray<string>,
                    };
                  }
                  names.push(entry.name);
                }
                names.sort(compareAscii);
                return { completed: true as const, consumed: count, names };
              },
              catch: () => new SkillInventoryError({ reason: "io-error" }),
            }),
          (dir) => Effect.promise(() => dir.close()).pipe(Effect.ignore),
        ).pipe(Effect.result);

        if (readDirResult._tag === "Failure") {
          continue;
        }
        enumeratedEntries += readDirResult.success.consumed;
        if (!readDirResult.success.completed) {
          truncated = true;
          break;
        }

        for (const name of readDirResult.success.names) {
          const entryLexicalPath = path.join(currentDir.dirPath, name);
          const resolvedEntry = yield* resolveCached(entryLexicalPath);
          if (resolvedEntry.status === "exhausted") {
            truncated = true;
            continue;
          }
          if (resolvedEntry.status !== "found") continue;

          // Reject symlink escapes crossing outside the approved supplemental root.
          if (!isWithinExactRoot(path, resolvedEntry.canonicalPath, canonicalRoot)) {
            continue;
          }

          if (resolvedEntry.info.type === "Directory") {
            if (currentDir.depth < SKILL_INVENTORY_MAX_SCAN_DEPTH) {
              if (!visitedDirs.has(resolvedEntry.canonicalPath)) {
                visitedDirs.add(resolvedEntry.canonicalPath);
                dirQueue.push({ dirPath: entryLexicalPath, depth: currentDir.depth + 1 });
              }
            } else {
              truncated = true;
            }
            continue;
          }

          if (resolvedEntry.info.type !== "File" || name.toLowerCase() !== "skill.md") {
            continue;
          }

          const canonicalFile = resolvedEntry.canonicalPath;
          if (!pathWithinByteCap(canonicalFile) || !pathWithinByteCap(entryLexicalPath)) {
            truncated = true;
            continue;
          }

          const copyId = canonicalCopyId(canonicalFile);
          const alias: PrivateCopyAlias = {
            aliasId: skillAliasId(rootId, entryLexicalPath),
            rootId,
            lexicalPath: entryLexicalPath,
            rootKind: "supplemental",
            approvedRootPath: path.resolve(rootSpec.directory),
          };

          const rootHit = yield* matchProtectedRoot(
            protectedRoots,
            entryLexicalPath,
            canonicalFile,
          );
          let fileProvenance: SkillProvenance =
            rootHit.provenance === undefined
              ? rootSpec.provenance
              : strongerProvenance(rootSpec.provenance, rootHit.provenance);
          const internalProtected =
            (stateDirectory !== null && isWithinExactRoot(path, canonicalFile, stateDirectory)) ||
            (yield* isInternalPath(canonicalFile));
          if (internalProtected) {
            fileProvenance = strongerProvenance(fileProvenance, "managed");
          }

          const existing = drafts.get(copyId);
          if (existing !== undefined) {
            existing.provenance = strongerProvenance(existing.provenance, fileProvenance);
            existing.protectedByServerState ||= internalProtected;
            addAliasToDraft(existing, alias);
            continue;
          }

          let fallbackName =
            truncateLabel(path.basename(path.dirname(entryLexicalPath))) ?? "skill";
          let description: string | undefined;

          const remainingReadBytes = SKILL_INVENTORY_MAX_AGGREGATE_READ_BYTES - aggregateBytesRead;
          if (remainingReadBytes <= 0) {
            truncated = true;
          } else {
            const prefix = yield* readPrefixBounded(
              canonicalFile,
              Math.min(SKILL_INVENTORY_MAX_PREFIX_BYTES, remainingReadBytes),
            );
            if (prefix !== null) {
              aggregateBytesRead += prefix.readLength;
              const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(prefix.bytes, {
                stream: true,
              });
              const frontmatter = parseSkillFrontmatter(text);
              if (frontmatter.kind === "parsed") {
                const parsedName = truncateLabel(frontmatter.name ?? "");
                if (parsedName !== undefined) fallbackName = parsedName;
                description = truncateLabel(frontmatter.description ?? "");
              }
            }
          }

          const supplementalDraft: EnrichedRowDraft = {
            copyId,
            identityMode: "canonical",
            kind: "file",
            origin: "supplemental",
            provenance: fileProvenance,
            protectedByServerState: internalProtected,
            name: fallbackName,
            description,
            canonicalPath: canonicalFile,
            stat: {
              dev: resolvedEntry.info.dev,
              ino: Option.getOrUndefined(resolvedEntry.info.ino),
            },
            aliasesByKey: new Map(),
            aliasesTruncated: false,
            observations: [],
            observationsTruncated: false,
            eligibleWinners: [],
            firstListIndex: Number.MAX_SAFE_INTEGER,
            copyScope: rootSpec.provenance === "workspace" ? "project" : "personal",
          };
          addAliasToDraft(supplementalDraft, alias);
          drafts.set(copyId, supplementalDraft);
        }
      }
    }

    // 3. Compute S0 foreign ranks across enabled file-backed winners.
    const foreignRanks = new Map<string, number>();
    for (const [pinKey, candidates] of winnersByPinKey) {
      candidates.sort(
        (a, b) =>
          a.scopeRank - b.scopeRank ||
          a.firstListIndex - b.firstListIndex ||
          compareAscii(a.copyId, b.copyId),
      );
      candidates.forEach((candidate, index) => {
        foreignRanks.set(`${pinKey}\0${candidate.copyId}`, index);
      });
    }

    // 4. Sort rows by copyId ascending, enforce per-row and 2 MiB snapshot caps.
    const sortedDrafts = [...drafts.values()].sort((a, b) => compareAscii(a.copyId, b.copyId));
    const rows: Array<SkillInventoryRow> = [];
    const descriptors = new Map<SkillRowId, PrivateCopyDescriptor>();
    let retainedBytes = estimateInstancesBytes(held.instances);

    for (const draft of sortedDrafts) {
      if (rows.length >= SKILL_INVENTORY_MAX_ROWS_PER_SNAPSHOT) {
        truncated = true;
        break;
      }

      const sortedAliases = [...draft.aliasesByKey.values()].sort(
        (a, b) => compareAscii(a.rootId, b.rootId) || compareAscii(a.aliasId, b.aliasId),
      );
      const aliasesTruncated =
        draft.aliasesTruncated || sortedAliases.length > SKILL_INVENTORY_MAX_ALIASES_PER_ROW;
      if (aliasesTruncated) truncated = true;
      const cappedAliases = sortedAliases.slice(0, SKILL_INVENTORY_MAX_ALIASES_PER_ROW);
      const wireAliases: ReadonlyArray<SkillInventoryAlias> = cappedAliases.map((alias) => ({
        aliasId: alias.aliasId,
        rootId: alias.rootId,
      }));

      const observations = draft.observations.map((obs): SkillInventoryObservation => {
        if (draft.kind !== "file" || obs.resolution !== "winner" || obs.pinKey === null) {
          return obs;
        }
        const rank = foreignRanks.get(`${obs.pinKey}\0${draft.copyId}`);
        return rank === undefined ? obs : { ...obs, foreignRank: rank };
      });

      const isProtected = draft.protectedByServerState || isProtectedProvenance(draft.provenance);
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
        aliases: wireAliases,
        aliasesTruncated,
        observations,
        observationsTruncated: draft.observationsTruncated,
      };

      const sortedWinners = [...draft.eligibleWinners].sort(
        (a, b) => compareAscii(a.instanceId, b.instanceId) || compareAscii(a.pinKey, b.pinKey),
      );
      const descriptor: PrivateCopyDescriptor = {
        copyId: draft.copyId,
        identityMode: draft.identityMode,
        kind: draft.kind,
        origin: draft.origin,
        protected: isProtected,
        canonicalPath: draft.canonicalPath,
        stat: draft.stat,
        aliases: cappedAliases,
        eligibleWinners: sortedWinners,
      };

      const entryBytes = estimateRowAndDescriptorBytes(row, descriptor);
      if (retainedBytes + entryBytes > SKILL_INVENTORY_MAX_RETAINED_SNAPSHOT_BYTES) {
        truncated = true;
        break;
      }
      retainedBytes += entryBytes;
      rows.push(row);
      descriptors.set(row.copyId, descriptor);
    }

    return {
      checkout: checkoutKind,
      coverage: resolveCoverage({
        grantTier: "enriched",
        truncated,
        pending: false,
      }),
      instances: held.instances,
      instancesTruncated: held.instancesTruncated,
      rows,
      descriptors,
      verifiedCheckout,
      isPendingHeldOnly: false,
    };
  });

  const pumpQueue = Effect.fn("SkillInventory.pumpQueue")(function* (): Effect.fn.Return<void> {
    while (runningJobs.size < SKILL_INVENTORY_MAX_RUNNING_JOBS && queuedJobs.size > 0) {
      const nextEntry = queuedJobs.entries().next();
      if (nextEntry.done) break;
      const [nextKey, nextJob] = nextEntry.value;
      queuedJobs.delete(nextKey);
      if (nextJob.waiters <= 0) continue;
      nextJob.state = "running";
      runningJobs.set(nextKey, nextJob);
      yield* Effect.forkIn(executeJob(nextJob), serviceScope, { startImmediately: true });
    }
  });

  const executeJob = (job: ActiveJob): Effect.Effect<void> =>
    job.runJob().pipe(
      Effect.exit,
      Effect.flatMap((exit) =>
        Effect.gen(function* () {
          if (Exit.isSuccess(exit)) {
            const completedAt = yield* Clock.currentTimeMillis;
            touchLru(
              canonicalCache,
              job.key,
              { completedAt, payload: exit.value },
              SKILL_INVENTORY_CACHE_MAX_ENTRIES,
            );
            yield* Deferred.succeed(job.deferred, exit.value);
          } else {
            const failure = Cause.findErrorOption(exit.cause);
            yield* Deferred.fail(
              job.deferred,
              Option.isSome(failure)
                ? failure.value
                : new SkillInventoryError({ reason: "io-error" }),
            );
          }
        }),
      ),
      Effect.ensuring(
        Effect.suspend(() => {
          job.state = "done";
          runningJobs.delete(job.key);
          return pumpQueue();
        }),
      ),
    );

  const admitOrJoinJob = Effect.fn("SkillInventory.admitOrJoinJob")(function* (
    key: string,
    runJob: () => Effect.Effect<InventorySnapshotPayload, SkillInventoryError>,
  ): Effect.fn.Return<ActiveJob | null> {
    const existingRunning = runningJobs.get(key);
    if (existingRunning !== undefined) {
      existingRunning.waiters += 1;
      return existingRunning;
    }
    const existingQueued = queuedJobs.get(key);
    if (existingQueued !== undefined) {
      existingQueued.waiters += 1;
      return existingQueued;
    }

    if (runningJobs.size < SKILL_INVENTORY_MAX_RUNNING_JOBS) {
      const job: ActiveJob = {
        key,
        deferred: yield* Deferred.make<InventorySnapshotPayload, SkillInventoryError>(),
        runJob,
        waiters: 1,
        state: "running",
      };
      runningJobs.set(key, job);
      yield* Effect.forkIn(executeJob(job), serviceScope, { startImmediately: true });
      return job;
    }

    if (queuedJobs.size < SKILL_INVENTORY_MAX_QUEUED_JOBS) {
      const job: ActiveJob = {
        key,
        deferred: yield* Deferred.make<InventorySnapshotPayload, SkillInventoryError>(),
        runJob,
        waiters: 1,
        state: "queued",
      };
      queuedJobs.set(key, job);
      return job;
    }

    return null;
  });

  const mintSessionSnapshot = (input: {
    readonly environmentId: EnvironmentId;
    readonly sessionId: AuthSessionId;
    readonly target: ResolvedProjectionTarget;
    readonly grantTier: SkillGrantTier;
    readonly createdAt: number;
    readonly payload: InventorySnapshotPayload;
  }): SkillSnapshotId => {
    const snapshotId = newSnapshotId();
    touchLru(
      sessionSnapshots,
      snapshotId,
      {
        snapshotId,
        environmentId: input.environmentId,
        sessionId: input.sessionId,
        logicalTargetKey: input.target.logicalKey,
        checkoutBinding: input.target.checkoutBinding,
        grantTier: input.grantTier,
        createdAt: input.createdAt,
        payload: input.payload,
      },
      SKILL_INVENTORY_CACHE_MAX_ENTRIES,
    );
    return snapshotId;
  };

  /**
   * Re-verifies approved aliases before opening a file. Kept separate so future S2 verified
   * materialized links can extend approved read sources without widening public wire IDs.
   */
  const verifyApprovedReadAliases = Effect.fn("SkillInventory.verifyApprovedReadAliases")(
    function* (
      descriptor: PrivateCopyDescriptor,
    ): Effect.fn.Return<"ok" | "missing" | "forbidden" | "unreadable"> {
      if (descriptor.canonicalPath === null || descriptor.aliases.length === 0) {
        return "missing";
      }
      let sawNotFound = false;
      let sawForbidden = false;
      let sawUnreadable = false;

      for (const alias of descriptor.aliases) {
        let resolved = yield* provideFsPath(resolvePathBounded(alias.lexicalPath));
        if (resolved.status === "found" && resolved.info.type === "Directory") {
          resolved = yield* provideFsPath(
            resolvePathBounded(path.join(alias.lexicalPath, "SKILL.md")),
          );
        }

        if (resolved.status === "not-found") {
          sawNotFound = true;
          continue;
        }
        if (resolved.status !== "found") {
          sawUnreadable = true;
          continue;
        }
        if (resolved.canonicalPath !== descriptor.canonicalPath) {
          sawForbidden = true;
          continue;
        }
        if (alias.rootKind === "supplemental") {
          if (alias.approvedRootPath === null) {
            sawForbidden = true;
            continue;
          }
          const currentRoot = yield* provideFsPath(resolvePathBounded(alias.approvedRootPath));
          if (
            currentRoot.status !== "found" ||
            !isWithinExactRoot(path, resolved.canonicalPath, currentRoot.canonicalPath)
          ) {
            sawForbidden = true;
            continue;
          }
        }
        return "ok";
      }

      if (sawForbidden) return "forbidden";
      if (sawNotFound) return "missing";
      if (sawUnreadable) return "unreadable";
      return "missing";
    },
  );

  const listInventory: SkillInventory["Service"]["listInventory"] = Effect.fn(
    "SkillInventory.listInventory",
  )(function* (input, context) {
    if (!context.scopes.includes(AuthOrchestrationReadScope)) {
      return yield* missingScopeError(AuthOrchestrationReadScope);
    }
    const grantTier: SkillGrantTier = context.scopes.includes(AuthFilesystemReadScope)
      ? "enriched"
      : "narrow";
    const limit = input.limit ?? SKILL_INVENTORY_DEFAULT_PAGE_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > SKILL_INVENTORY_MAX_PAGE_LIMIT) {
      return yield* new SkillInventoryError({ reason: "cursor-invalid" });
    }
    if (input.refresh === true && input.cursor !== undefined) {
      return yield* new SkillInventoryError({ reason: "cursor-invalid" });
    }

    const decodedCursor = input.cursor === undefined ? null : decodeInventoryCursor(input.cursor);
    if (input.cursor !== undefined && decodedCursor === null) {
      return yield* new SkillInventoryError({ reason: "cursor-invalid" });
    }

    const environmentId = yield* currentEnvironmentId;
    const resolvedTarget = yield* resolveProjectionTarget(input.target);
    const now = yield* Clock.currentTimeMillis;

    if (decodedCursor !== null) {
      const entry = getLru(sessionSnapshots, decodedCursor.snapshotId);
      if (entry === undefined) {
        return yield* new SkillInventoryError({ reason: "cursor-expired" });
      }
      if (now - entry.createdAt >= SKILL_INVENTORY_CACHE_TTL_MS) {
        sessionSnapshots.delete(decodedCursor.snapshotId);
        return yield* new SkillInventoryError({ reason: "cursor-expired" });
      }
      if (
        entry.environmentId !== environmentId ||
        entry.sessionId !== context.sessionId ||
        entry.logicalTargetKey !== resolvedTarget.logicalKey ||
        entry.grantTier !== grantTier
      ) {
        return yield* new SkillInventoryError({ reason: "cursor-invalid" });
      }
      if (entry.checkoutBinding !== resolvedTarget.checkoutBinding) {
        return yield* new SkillInventoryError({ reason: "snapshot-changed" });
      }
      if (decodedCursor.offset > entry.payload.rows.length) {
        return yield* new SkillInventoryError({ reason: "cursor-invalid" });
      }
      return sliceInventoryPage({
        snapshotId: entry.snapshotId,
        payload: entry.payload,
        offset: decodedCursor.offset,
        limit,
      });
    }

    if (grantTier === "narrow") {
      const payload = yield* buildHeldLexicalPayload({
        target: resolvedTarget,
        grantTier: "narrow",
        pending: false,
        now,
      });
      const snapshotId = mintSessionSnapshot({
        environmentId,
        sessionId: context.sessionId,
        target: resolvedTarget,
        grantTier: "narrow",
        createdAt: now,
        payload,
      });
      return sliceInventoryPage({ snapshotId, payload, offset: 0, limit });
    }

    const jobKey = `${environmentId}\0${resolvedTarget.logicalKey}\0${resolvedTarget.checkoutBinding}\0${grantTier}`;
    if (input.refresh !== true) {
      const cached = getLru(canonicalCache, jobKey);
      if (cached !== undefined) {
        if (now - cached.completedAt < SKILL_INVENTORY_CACHE_TTL_MS) {
          const snapshotId = mintSessionSnapshot({
            environmentId,
            sessionId: context.sessionId,
            target: resolvedTarget,
            grantTier: "enriched",
            createdAt: now,
            payload: cached.payload,
          });
          return sliceInventoryPage({ snapshotId, payload: cached.payload, offset: 0, limit });
        }
        canonicalCache.delete(jobKey);
      }
    }

    const job = yield* admitOrJoinJob(jobKey, () => runEnrichedScanJob(resolvedTarget));
    if (job !== null) {
      const awaited = yield* Deferred.await(job.deferred).pipe(
        Effect.timeoutOption(Duration.millis(SKILL_INVENTORY_WAIT_MS)),
        Effect.ensuring(
          Effect.sync(() => {
            job.waiters = Math.max(0, job.waiters - 1);
            if (job.waiters === 0 && job.state === "queued") {
              queuedJobs.delete(job.key);
            }
          }),
        ),
      );
      if (Option.isSome(awaited)) {
        const createdAt = yield* Clock.currentTimeMillis;
        const snapshotId = mintSessionSnapshot({
          environmentId,
          sessionId: context.sessionId,
          target: resolvedTarget,
          grantTier: "enriched",
          createdAt,
          payload: awaited.value,
        });
        return sliceInventoryPage({ snapshotId, payload: awaited.value, offset: 0, limit });
      }
    }

    // Unadmitted or timed-out waiter receives held results marked partial-pending without mutating cache.
    const fallbackNow = yield* Clock.currentTimeMillis;
    const pendingPayload = yield* buildHeldLexicalPayload({
      target: resolvedTarget,
      grantTier: "enriched",
      pending: true,
      now: fallbackNow,
    });
    const snapshotId = mintSessionSnapshot({
      environmentId,
      sessionId: context.sessionId,
      target: resolvedTarget,
      grantTier: "enriched",
      createdAt: fallbackNow,
      payload: pendingPayload,
    });
    return sliceInventoryPage({ snapshotId, payload: pendingPayload, offset: 0, limit });
  });

  const readFile: SkillInventory["Service"]["readFile"] = Effect.fn("SkillInventory.readFile")(
    function* (input, context) {
      if (!context.scopes.includes(AuthOrchestrationReadScope)) {
        return yield* missingScopeError(AuthOrchestrationReadScope);
      }
      if (!context.scopes.includes(AuthFilesystemReadScope)) {
        return yield* missingScopeError(AuthFilesystemReadScope);
      }

      const environmentId = yield* currentEnvironmentId;
      const resolvedTarget = yield* resolveProjectionTarget(input.target);
      const now = yield* Clock.currentTimeMillis;

      const entry = getLru(sessionSnapshots, input.snapshotId);
      if (entry === undefined) {
        return yield* new SkillInventoryError({ reason: "cursor-expired" });
      }
      if (now - entry.createdAt >= SKILL_INVENTORY_CACHE_TTL_MS) {
        sessionSnapshots.delete(input.snapshotId);
        return yield* new SkillInventoryError({ reason: "cursor-expired" });
      }
      if (
        entry.environmentId !== environmentId ||
        entry.sessionId !== context.sessionId ||
        entry.logicalTargetKey !== resolvedTarget.logicalKey
      ) {
        return yield* new SkillInventoryError({ reason: "cursor-invalid" });
      }
      if (entry.grantTier === "narrow" || entry.payload.isPendingHeldOnly) {
        return yield* new SkillInventoryError({ reason: "snapshot-changed" });
      }
      if (entry.checkoutBinding !== resolvedTarget.checkoutBinding) {
        return yield* new SkillInventoryError({ reason: "snapshot-changed" });
      }

      let currentVerifiedCwd: string | null = null;
      if (!resolvedTarget.isEnvironmentOnly) {
        if (resolvedTarget.projectId === null || resolvedTarget.workspaceRoot === null) {
          return yield* new SkillInventoryError({ reason: "target-unavailable" });
        }
        const currentCheckout = yield* resolveCheckout({
          projectId: resolvedTarget.projectId,
          workspaceRoot: resolvedTarget.workspaceRoot,
          worktreePath: resolvedTarget.worktreePath,
        }).pipe(Effect.mapError(() => new SkillInventoryError({ reason: "target-unavailable" })));

        const prev = entry.payload.verifiedCheckout;
        const prevCwd =
          prev === null ? null : prev.kind === "worktree-missing" ? prev.registeredCwd : prev.cwd;
        const nextCwd =
          currentCheckout.kind === "worktree-missing"
            ? currentCheckout.registeredCwd
            : currentCheckout.cwd;
        if (prev === null || prev.kind !== currentCheckout.kind || prevCwd !== nextCwd) {
          return yield* new SkillInventoryError({ reason: "snapshot-changed" });
        }
        currentVerifiedCwd =
          currentCheckout.kind === "worktree-missing" ? null : currentCheckout.cwd;
      }

      const descriptor = entry.payload.descriptors.get(input.copyId);
      if (descriptor === undefined) {
        return { status: "missing", copyId: input.copyId };
      }
      if (descriptor.kind === "virtual") {
        return { status: "virtual", copyId: input.copyId };
      }
      if (descriptor.canonicalPath === null || descriptor.stat === null) {
        return { status: "missing", copyId: input.copyId };
      }

      const aliasCheck = yield* verifyApprovedReadAliases(descriptor);
      if (aliasCheck !== "ok") {
        return { status: aliasCheck, copyId: input.copyId };
      }

      if (yield* isInternalPath(descriptor.canonicalPath)) {
        return { status: "forbidden", copyId: input.copyId };
      }
      if (path.basename(descriptor.canonicalPath).toLowerCase() !== "skill.md") {
        return { status: "forbidden", copyId: input.copyId };
      }

      const opened = yield* Effect.gen(function* () {
        const handle = yield* fileSystem.open(descriptor.canonicalPath!, { flag: "r" });
        const openedStat = yield* handle.stat;
        if (openedStat.type !== "File") {
          return { kind: "status" as const, status: "forbidden" as const };
        }
        if (!sameFileIdentity(descriptor.stat!, openedStat)) {
          return { kind: "changed" as const };
        }
        const rechecked = yield* fileSystem.lstat(descriptor.canonicalPath!);
        if (!sameFileIdentity(descriptor.stat!, rechecked)) {
          return { kind: "changed" as const };
        }
        if (openedStat.size < 0n || openedStat.size > BigInt(Number.MAX_SAFE_INTEGER)) {
          return { kind: "status" as const, status: "unreadable" as const };
        }
        const fullByteLength = Number(openedStat.size);
        const buffer = new Uint8Array(ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES + 1);
        let offset = 0;
        while (offset < buffer.length) {
          const n = yield* handle.read(buffer.subarray(offset));
          if (n === 0) break;
          offset += n;
        }
        const bytesRead = buffer.subarray(0, offset);
        const truncated =
          fullByteLength > ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES ||
          bytesRead.length > ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES;
        const previewBytes = truncated
          ? bytesRead.subarray(0, ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES)
          : bytesRead;
        const byteLength = Math.max(fullByteLength, bytesRead.length);
        return {
          kind: "found" as const,
          openedStat,
          previewBytes,
          truncated,
          byteLength,
        };
      }).pipe(Effect.scoped, Effect.result);

      if (opened._tag === "Failure") {
        const tag = opened.failure.reason._tag;
        if (tag === "NotFound") return { status: "missing", copyId: input.copyId };
        if (tag === "PermissionDenied") return { status: "forbidden", copyId: input.copyId };
        return { status: "unreadable", copyId: input.copyId };
      }
      if (opened.success.kind === "changed") {
        return yield* new SkillInventoryError({ reason: "snapshot-changed" });
      }
      if (opened.success.kind === "status") {
        return { status: opened.success.status, copyId: input.copyId };
      }

      const { openedStat, previewBytes, truncated, byteLength } = opened.success;
      const { content, validUtf8 } = decodePreviewBytes(previewBytes, truncated);

      let s0EditContext: SkillS0EditContext | undefined;
      if (
        !truncated &&
        validUtf8 &&
        !descriptor.protected &&
        descriptor.origin === "provider" &&
        entry.payload.checkout !== "worktree-missing"
      ) {
        for (const winner of descriptor.eligibleWinners) {
          const evaluated = yield* activePrompts.evaluateSkillEditContext({
            instanceId: winner.instanceId,
            driver: winner.driver,
            skill: winner.skill,
            cwd: currentVerifiedCwd,
            file: {
              file: winner.lexicalFilePath,
              real: descriptor.canonicalPath,
              info: openedStat,
            },
            bytes: previewBytes,
            protectedCopy: descriptor.protected,
          });
          if (evaluated !== undefined) {
            s0EditContext = evaluated;
            break;
          }
        }
      }

      return {
        status: "found",
        copyId: input.copyId,
        content,
        truncated,
        validUtf8,
        byteLength,
        ...(s0EditContext === undefined ? {} : { s0EditContext }),
      };
    },
  );

  return SkillInventory.of({ listInventory, readFile });
});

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
  }),
);
