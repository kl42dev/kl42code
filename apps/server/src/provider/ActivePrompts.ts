// @effect-diagnostics nodeBuiltinImport:off - Synchronous digest of bytes in memory and checked descriptor writes.
import * as NodeCrypto from "node:crypto";
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import {
  ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES,
  type ActivePromptCreateSkillInput,
  type ActivePromptCreateSkillResult,
  type ActivePromptDeleteSkillInput,
  type ActivePromptDeleteSkillResult,
  type ActivePromptCatalogInstanceList,
  type ActivePromptListSkillsInput,
  type ActivePromptListSkillsResult,
  type ActivePromptManagedSkillKind,
  type ActivePromptReadSkillInput,
  type ActivePromptReadSkillResult,
  ActivePromptSkillError,
  ActivePromptSkillName,
  type ActivePromptWriteSkillInput,
  type ActivePromptWriteSkillResult,
  DEFAULT_SERVER_SETTINGS,
  activePromptCatalogDeliveryOrder,
  activePromptCatalogCopyScope,
  activePromptCopyListing,
  activePromptLexicalCopyId,
  activePromptManagedSkillKind,
  activePromptSkillCreationRoots,
  activePromptSkillKey,
  activePromptSkillSlug,
  activePromptSkillsByName,
  isActivePromptProjectScope,
  isProviderSkillListPending,
  isProviderWorkspaceSnapshotCurrent,
  isProviderWorkspaceSnapshotPending,
  type OrchestrationV2AppThread,
  PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type SkillS0EditContext,
  mergeActivePromptCatalog,
  resolveEffectiveActivePromptSkills,
  type ServerProvider,
  type ServerProviderSkill,
  type ThreadId,
} from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  ACTIVE_PROMPT_SKILL_MAX_CHARS,
  renderActivePromptsBlock,
  type ResolvedActivePrompt,
  stripSkillFrontmatter,
} from "@t3tools/provider-core/server/activePrompts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  createExclusiveFileInCheckedDirectory,
  unlinkInCheckedDirectory,
} from "../assets/CheckedDirectory.ts";
import {
  openMediaFile,
  openWritableMediaFile,
  readMediaFileBytes,
  type MediaFileIdentity,
} from "../assets/MediaFile.ts";
import { makeServerInternalPathGuard } from "../auth/serverInternalPaths.ts";
import { makeLibraryPrompts } from "../library/LibraryPrompts.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { removeEmptyDirectory } from "../vcs/removeEmptyDirectory.ts";
import { isWithinRoot, KnownWorkspaces } from "../workspace/KnownWorkspaces.ts";
import {
  isWithinExactRoot,
  isWithinResolvedRoot,
  nativeRealPath as realPath,
  realPathThroughExisting,
  type ResolvedPath,
} from "../workspace/resolvedPaths.ts";
import { resolveClaudeConfigDirPath } from "./Drivers/ClaudeSkills.ts";
import { ProviderInstanceRegistry } from "./ProviderInstanceRegistry.ts";
import {
  ProviderRegistry,
  workspaceSnapshotScanDirectory,
  workspaceSnapshotSkillsSettleAt,
} from "./ProviderRegistry.ts";

/** How long the manager's catalog waits for an instance's folder scan before answering without it. */
const CATALOG_SCAN_WAIT = Duration.seconds(4);
const CATALOG_FOLLOW_UP_WAIT = Duration.minutes(1);
/**
 * All a turn or an extension pull spends on pins its provider does not list, discovery and file
 * reads together. The extension's whole pull gives up after 2 s, its own names included.
 */
const FOREIGN_RESOLUTION_BUDGET = Duration.millis(600);
/** Total elapsed time from a pull's start after which foreign lookup is skipped to keep own names. */
const PULL_FOREIGN_DEADLINE_MS = 1500;
/** The part of that budget spent waiting for an instance's first list of the folder. */
const FIRST_LIST_WAIT = Duration.millis(300);
/** Drivers whose extensions pull active prompts themselves and ignore the turn's block. */
const PULL_ONLY_DRIVERS = new Set(["omp", "pi"]);

interface ActivePromptsTurnInput {
  readonly appThread: Pick<
    OrchestrationV2AppThread,
    "id" | "activePromptSkills" | "activePromptsReset" | "captain"
  > & {
    readonly projectId?: ProjectId;
  };
  readonly instanceId: ProviderInstanceId;
  readonly driver?: ProviderDriverKind | undefined;
  readonly cwd: string | null;
  /** The provider conversation already holds earlier turns, which may carry earlier active prompts. */
  readonly conversationHasEarlierTurns: boolean;
}

const utf8 = new TextEncoder();

function formatYamlScalar(value: string): string {
  if (
    value === "" ||
    /[:#[\]{}&*!|>'"%@`?\n\r]/.test(value) ||
    /^\s|\s$/.test(value) ||
    /^(true|false|null|yes|no|on|off|~)$/i.test(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}

function formatNewActivePromptSkillMarkdown(input: {
  readonly name: string;
  readonly description?: string | undefined;
  readonly body: string;
}): string {
  const lines = ["---", `name: ${formatYamlScalar(input.name)}`];
  const description = input.description?.trim();
  if (description) {
    lines.push(`description: ${formatYamlScalar(description)}`);
  }
  lines.push("---");
  const body = input.body.trim();
  return body.length > 0 ? `${lines.join("\n")}\n\n${body}\n` : `${lines.join("\n")}\n`;
}

const revisionOf = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

// Opaque to clients, with the same identity format for previews and mutations.
const skillFileId = (real: string, info: FileSystem.File.Info) =>
  NodeCrypto.createHash("sha256")
    .update(`${real}\0${Option.getOrElse(info.ino, () => "")}`)
    .digest("hex")
    .slice(0, 32);

const skillFileIdFromStats = (real: string, info: NodeFS.BigIntStats) =>
  NodeCrypto.createHash("sha256")
    .update(`${real}\0${info.ino === 0n ? "" : info.ino.toString()}`)
    .digest("hex")
    .slice(0, 32);

const mediaIdentityFromInfo = (info: FileSystem.File.Info): MediaFileIdentity | undefined => {
  const ino = Option.getOrUndefined(info.ino);
  if (ino === undefined || ino === 0n) return undefined;
  return { device: String(info.dev), inode: ino.toString() };
};

const sameSkillFile = (left: FileSystem.File.Info, right: FileSystem.File.Info) =>
  right.type === "File" &&
  left.dev === right.dev &&
  Option.getOrUndefined(left.ino) === Option.getOrUndefined(right.ino);

const sameSkillFileStats = (left: FileSystem.File.Info, right: NodeFS.BigIntStats) =>
  right.isFile() &&
  BigInt(left.dev) === right.dev &&
  Option.getOrUndefined(left.ino) === (right.ino === 0n ? undefined : right.ino);

async function readHandleBytesBounded(
  handle: NodeFSP.FileHandle,
  maxBytes: number,
): Promise<Uint8Array> {
  const buffer = new Uint8Array(maxBytes);
  let offset = 0;
  while (offset < maxBytes) {
    const { bytesRead } = await handle.read(buffer, offset, maxBytes - offset, offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

async function writeHandleBytesAndTruncate(
  handle: NodeFSP.FileHandle,
  bytes: Uint8Array,
): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset, offset);
    if (bytesWritten <= 0) {
      throw new Error("Short write while saving skill file.");
    }
    offset += bytesWritten;
  }
  await handle.truncate(bytes.byteLength);
}

/**
 * Decodes at most the content cap without splitting a character. Partial or invalid UTF-8 reads
 * stay read-only, since saving them would drop or rewrite bytes the editor never saw.
 */
function decodeSkillBytes(bytes: Uint8Array) {
  const truncated = bytes.length > ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES;
  if (truncated) {
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      bytes.subarray(0, ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES),
      { stream: true },
    );
    return { rawContent: text, truncated, validUtf8: false, revision: undefined };
  }
  try {
    const text = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }).decode(bytes);
    return { rawContent: text, truncated, validUtf8: true, revision: revisionOf(bytes) };
  } catch {
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
    return { rawContent: text, truncated, validUtf8: false, revision: undefined };
  }
}

const MAX_MANAGED_EDIT_CHECK_ENTRIES = 256;

interface EvaluateSkillEditContextInput {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly skillName: string;
  readonly cwd: string | null;
  readonly file: {
    readonly file: string;
    readonly real: string;
    readonly info: FileSystem.File.Info;
  };
  readonly bytes: Uint8Array;
}

export class ActivePrompts extends Context.Service<
  ActivePrompts,
  {
    /**
     * The standing-instruction block for the thread's next model execution. Undefined when
     * nothing applies and the conversation cannot hold earlier prompts; with the Labs setting off
     * or nothing resolving, it is otherwise the short revocation block. Never fails.
     */
    readonly forTurn: (input: ActivePromptsTurnInput) => Effect.Effect<string | undefined>;
    /**
     * The pinned skills that apply to a thread now, for the OMP and Pi extensions at each agent
     * start: a name the agent lists, by the name T3 discovered, for it to read from its own skill
     * files, or the text T3 read from another provider's copy when it lists none. Undefined for a
     * thread with no pins or defaults; empty with the Labs setting off or explicit off. Never fails.
     */
    readonly forThread: (input: {
      readonly threadId: ThreadId;
      readonly instanceId: ProviderInstanceId;
      readonly driver?: ProviderDriverKind | undefined;
    }) => Effect.Effect<ReadonlyArray<string | ResolvedActivePrompt> | undefined>;
    /** Every enabled instance's skills for a folder, merged by name. */
    readonly listSkills: (
      input: ActivePromptListSkillsInput,
    ) => Effect.Effect<ActivePromptListSkillsResult, ActivePromptSkillError>;
    readonly readSkill: (
      input: ActivePromptReadSkillInput,
    ) => Effect.Effect<ActivePromptReadSkillResult, ActivePromptSkillError>;
    /**
     * Computes S0 edit eligibility and tokens from a held winning listing and already-read bytes
     * without invoking provider discovery. Returns undefined when editing must be withheld.
     */
    readonly evaluateSkillEditContext: (
      input: EvaluateSkillEditContextInput,
    ) => Effect.Effect<SkillS0EditContext | undefined>;
    readonly writeSkill: (
      input: ActivePromptWriteSkillInput,
    ) => Effect.Effect<ActivePromptWriteSkillResult, ActivePromptSkillError>;
    readonly createSkill: (
      input: ActivePromptCreateSkillInput,
    ) => Effect.Effect<ActivePromptCreateSkillResult, ActivePromptSkillError>;
    readonly deleteSkill: (
      input: ActivePromptDeleteSkillInput,
    ) => Effect.Effect<ActivePromptDeleteSkillResult, ActivePromptSkillError>;
  }
>()("t3/provider/ActivePrompts") {}

export const layer = Layer.effect(
  ActivePrompts,
  Effect.gen(function* () {
    const libraryPrompts = yield* makeLibraryPrompts;
    const loader = yield* T3ProjectFileLoader.make;
    const settings = yield* ServerSettings.ServerSettingsService;
    // Optional so orchestration test runtimes without providers still build; none means no prompts.
    const providerRegistry = yield* Effect.serviceOption(ProviderRegistry);
    // Tells a driver without skill discovery from a failed scan; without it, scans decide alone.
    const instanceRegistry = yield* Effect.serviceOption(ProviderInstanceRegistry);
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const ignoreMissingPathCase = platform === "darwin" || platform === "win32";
    const homeDirectory = yield* Effect.serviceOption(HostProcess.HomeDirectory);
    // Read once here: references resolve in the caller's context, which may not be this layer's.
    const hostEnvironment = yield* HostProcess.Environment;
    const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    // Without it no folder counts as a project, so file management only reaches personal skills.
    const knownWorkspaces = yield* Effect.serviceOption(KnownWorkspaces);
    // Without it a cleaned-up managed worktree is scanned as it is, which may list nothing.
    const projectService = yield* Effect.serviceOption(ProjectService);
    const serviceScope = yield* Effect.scope;
    const internalPathGuard = Option.isSome(serverConfig)
      ? yield* makeServerInternalPathGuard.pipe(
          Effect.provideService(ServerConfig.ServerConfig, serverConfig.value),
        )
      : undefined;
    const isInternalPath = (filePath: string) =>
      internalPathGuard ? internalPathGuard.isProtectedPath(filePath) : Effect.succeed(false);
    const isInternalCanonicalPath = (canonicalPath: string) =>
      internalPathGuard !== undefined && internalPathGuard.isProtectedCanonicalPath(canonicalPath);
    // Unavailable pins per thread, so a missing skill is logged once per change, not every turn.
    const reportedUnavailable = new Map<OrchestrationV2AppThread["id"], string>();
    // One mutation at a time, so a revision check and its write cannot interleave with another save.
    const mutationLock = yield* Semaphore.make(1);
    // A pin nothing listed, by folder and name, until the held lists change or the entry expires.
    const missingPins = new Map<string, { readonly inventory: string; readonly until: number }>();
    // When a pin lookup last started a background refresh, by instance and folder.
    const backgroundRefreshes = new Map<string, number>();
    // The rescan marker an instance had when a pin lookup last waited for its first list there.
    const coldWaits = new Map<string, string>();
    // Background warm-ups started by a pull-only provider's turn, by instance and folder.
    const warmUpsInFlight = new Set<string>();

    const currentSettings = settings.getSettings.pipe(
      Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS),
    );

    // Survives restarts beside the server's other state files; absent where prompts never applied.
    const appliedMarker = Option.isSome(serverConfig)
      ? path.join(serverConfig.value.stateDir, "active-prompts-applied")
      : null;
    let appliedOnEnvironment =
      appliedMarker !== null &&
      (yield* fileSystem.exists(appliedMarker).pipe(Effect.orElseSucceed(() => false)));
    // Written once, before the first delivery, so later turns can still revoke it.
    const recordApplied = Effect.fn("ActivePrompts.recordApplied")(function* () {
      if (appliedOnEnvironment) return;
      appliedOnEnvironment = true;
      if (appliedMarker === null) return;
      yield* fileSystem.writeFileString(appliedMarker, "", { flag: "wx" }).pipe(
        Effect.catchIf(
          (cause) => cause.reason._tag === "AlreadyExists",
          () => Effect.void,
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record that active prompts applied.", { cause }),
        ),
      );
    });

    /**
     * What applies to the thread now. With nothing to apply, a thread with an explicit override, or
     * a resumed conversation whose thread was reset from one or whose environment ever applied
     * active prompts, is told earlier ones no longer apply. These facts are durable, so a
     * revocation survives restarts, retries and upgrades.
     */
    const resolveEffectivePins = Effect.fn("ActivePrompts.resolveEffectivePins")(function* (input: {
      readonly projectId?: ProjectId | undefined;
      readonly driver?: ProviderDriverKind | undefined;
      readonly cwd: string | null;
      readonly settings: typeof DEFAULT_SERVER_SETTINGS;
      readonly explicit: ReadonlyArray<string> | undefined;
      readonly reset: boolean;
      readonly conversationHasEarlierTurns: boolean;
    }) {
      const resolvedSettings = input.settings;
      const projectOverrides =
        input.projectId === undefined
          ? undefined
          : resolvedSettings.projectSettingsOverrides[input.projectId];
      const driverMap = projectOverrides?.activePromptSkillsByDriver;
      const driverDefaults =
        input.driver !== undefined &&
        driverMap !== undefined &&
        Object.hasOwn(driverMap, input.driver)
          ? driverMap[input.driver]
          : undefined;
      const projectFile =
        resolvedSettings.activePromptsEnabled &&
        input.cwd &&
        input.explicit === undefined &&
        driverDefaults === undefined &&
        projectOverrides?.defaultActivePromptSkills === undefined
          ? Option.getOrUndefined(yield* loader.load(input.cwd))?.library?.activePrompts
          : undefined;
      const environmentDefaults = resolvedSettings.defaultActivePromptSkills;
      const { source, configured, effective } = resolveEffectiveActivePromptSkills({
        enabled: resolvedSettings.activePromptsEnabled,
        thread: input.explicit,
        projectFile,
        driver: driverDefaults,
        project: projectOverrides?.defaultActivePromptSkills,
        environment: environmentDefaults.length > 0 ? environmentDefaults : undefined,
      });
      const { pinned, prompts, selectionFailed } = yield* libraryPrompts(
        input.projectId,
        resolvedSettings.activePromptsEnabled && !(source === "thread" && configured.length === 0)
          ? input.cwd
          : null,
        effective,
      );
      if (selectionFailed && (pinned.length === 0 || input.driver === "piDurable"))
        return { kind: "unavailable" as const };
      // Pi Durable stages Library text but does not support native harness pins.
      if (input.driver === "piDurable") {
        if (prompts.size === 0) return { kind: "none" as const };
        return {
          kind: "active" as const,
          selectionFailed,
          pinned: pinned.filter((name) => prompts.has(activePromptSkillKey(name))),
          prompts,
        };
      }
      if (pinned.length > 0) {
        yield* recordApplied();
        return { kind: "active" as const, pinned, prompts, selectionFailed };
      }
      const mayHoldEarlier =
        source === "thread" ||
        source === "driver" ||
        (!resolvedSettings.activePromptsEnabled && configured.length > 0) ||
        ((appliedOnEnvironment || input.reset) && input.conversationHasEarlierTurns);
      return mayHoldEarlier ? { kind: "revoke" as const } : { kind: "none" as const };
    });

    const providerFor = Effect.fn("ActivePrompts.providerFor")(function* (
      instanceId: ProviderInstanceId,
      cwd: string | null,
      directory?: string,
    ) {
      if (Option.isNone(providerRegistry)) return undefined;
      const registry = providerRegistry.value;
      const scanCwd = cwd === null ? undefined : (directory ?? (yield* scanDirectory(cwd)));
      const providers =
        cwd === null
          ? yield* registry.getProviders
          : yield* registry.refreshWorkspaceSnapshot({
              instanceId,
              cwd,
              ...(scanCwd === undefined || scanCwd === cwd ? {} : { scanCwd }),
            });
      return providers.find((candidate) => candidate.instanceId === instanceId);
    });

    const skillsFor = Effect.fn("ActivePrompts.skillsFor")(function* (
      instanceId: ProviderInstanceId,
      cwd: string | null,
      directory?: string,
      includePendingMachineFallback = false,
    ) {
      if (Option.isNone(providerRegistry)) return [];
      const scanCwd = cwd === null ? undefined : (directory ?? (yield* scanDirectory(cwd)));
      const provider = yield* providerFor(instanceId, cwd, scanCwd);
      if (provider === undefined) return [] as ReadonlyArray<ServerProviderSkill>;
      return heldSkills(
        provider,
        cwd,
        scanCwd,
        yield* Clock.currentTimeMillis,
        includePendingMachineFallback,
      );
    });

    const heldSnapshot = (
      provider: ServerProvider | undefined,
      cwd: string | null,
      scanCwd?: string,
    ) =>
      provider?.workspaceSnapshots?.find(
        (snapshot) =>
          snapshot.cwd === cwd &&
          (scanCwd === undefined || workspaceSnapshotScanDirectory(snapshot) === scanCwd),
      );
    const withoutProjectSkills = (skills: ReadonlyArray<ServerProviderSkill>) =>
      skills.filter((skill) => !isActivePromptProjectScope(skill.scope));
    const catalogStatusSkills = (
      skills: ReadonlyArray<ServerProviderSkill>,
      cwd: string | null,
    ) => {
      const launchCwd = Option.isSome(serverConfig) ? path.resolve(serverConfig.value.cwd) : null;
      if (cwd === null || launchCwd === null || path.resolve(cwd) === launchCwd) {
        return withoutProjectSkills(skills);
      }
      const home = Option.getOrUndefined(homeDirectory);
      const personalRoots =
        home !== undefined && path.resolve(home) === launchCwd
          ? [".config/opencode/skills", ".agents/skills", ".claude/skills"].map((folder) =>
              path.join(launchCwd, folder),
            )
          : [];
      return skills.filter(
        (skill) =>
          !isActivePromptProjectScope(skill.scope) &&
          (skill.scope !== undefined ||
            !path.isAbsolute(skill.path) ||
            !isWithinRoot(path, skill.path, launchCwd) ||
            personalRoots.some((root) => isWithinRoot(path, skill.path, root))),
      );
    };
    const skillsWithMachineFallback = (
      provider: ServerProvider,
      snapshot: NonNullable<ReturnType<typeof heldSnapshot>>,
      now: number,
      includePendingMachineFallback = false,
    ) => {
      if (
        !(includePendingMachineFallback && isProviderSkillListPending(snapshot)) &&
        (workspaceSnapshotSkillsSettleAt(snapshot) ?? 0) <= now
      ) {
        return snapshot.skills;
      }
      const names = new Set(snapshot.skills.map(({ name }) => activePromptSkillKey(name)));
      return [
        ...snapshot.skills,
        ...provider.skills.filter(
          (skill) =>
            !names.has(activePromptSkillKey(skill.name)) &&
            !isActivePromptProjectScope(skill.scope) &&
            activePromptCatalogCopyScope(skill, snapshot.cwd) !== "project",
        ),
      ];
    };
    const heldSkills = (
      provider: ServerProvider,
      cwd: string | null,
      scanCwd: string | undefined,
      now: number,
      includePendingMachineFallback = false,
    ) => {
      const snapshot = heldSnapshot(provider, cwd, scanCwd);
      return snapshot === undefined
        ? withoutProjectSkills(provider.skills)
        : skillsWithMachineFallback(provider, snapshot, now, includePendingMachineFallback);
    };

    // The folder a driver scans: a cleaned-up T3 worktree is read through its project.
    const scanDirectory = (cwd: string) =>
      Option.isSome(projectService)
        ? projectService.value.workspaceScanDirectory(cwd)
        : Effect.succeed(cwd);

    const discoveringInstances = Effect.fn("ActivePrompts.discoveringInstances")(function* () {
      if (Option.isNone(instanceRegistry)) return undefined;
      return new Set(
        (yield* instanceRegistry.value.listInstances)
          .filter((instance) => instance.snapshotForCwd !== undefined)
          .map((instance) => instance.instanceId),
      );
    });

    /**
     * One instance's list for the catalog. A scan still running after `wait` answers with what the
     * instance listed before and keeps running in the registry, which caches its result.
     */
    const catalogListFor = Effect.fn("ActivePrompts.catalogListFor")(function* (input: {
      readonly provider: ServerProvider;
      readonly cwd: string | null;
      readonly scanCwd: string | undefined;
      readonly discovers: boolean | undefined;
      readonly wait: Duration.Input;
      readonly refresh: boolean;
    }): Effect.fn.Return<ActivePromptCatalogInstanceList<ServerProviderSkill>> {
      const { provider, cwd } = input;
      const machine = (skills: ReadonlyArray<ServerProviderSkill>) =>
        skills.length === 0 && input.discovers === false ? "unsupported" : "ready";
      if (cwd === null || input.discovers === false || Option.isNone(providerRegistry)) {
        if (Option.isSome(providerRegistry)) {
          const target = { instanceId: provider.instanceId, cwd: null };
          if (cwd !== null) {
            const refresh =
              input.refresh &&
              (yield* providerRegistry.value.workspaceSkillInventory(target)).outcome !==
                "unsupported";
            yield* providerRegistry.value
              .refreshMachineSkills(provider.instanceId, refresh)
              .pipe(Effect.timeoutOption(input.wait));
          }
          const inventory = yield* providerRegistry.value.workspaceSkillInventory(target);
          if (inventory.outcome !== "unsupported") {
            const skills = catalogStatusSkills(inventory.machineSkills ?? provider.skills, cwd);
            const status =
              inventory.retryAfterMs !== undefined ||
              inventory.outcome === "scanning" ||
              inventory.outcome === "missing"
                ? "pending"
                : inventory.outcome === "stale" || inventory.outcome === "failed"
                  ? inventory.outcome
                  : "ready";
            return {
              instanceId: provider.instanceId,
              status,
              skills,
              ...(inventory.retryAfterMs === undefined
                ? {}
                : { retryAfterMs: inventory.retryAfterMs }),
            };
          }
        }
        const skills = catalogStatusSkills(provider.skills, cwd);
        return {
          instanceId: provider.instanceId,
          status: machine(skills),
          skills,
        };
      }
      const registry = providerRegistry.value;
      yield* registry
        .refreshWorkspaceSnapshot({
          instanceId: provider.instanceId,
          cwd,
          skillsOnly: true,
          ...(input.scanCwd === undefined || input.scanCwd === cwd
            ? {}
            : { scanCwd: input.scanCwd }),
          ...(input.refresh ? { fresh: true, keepOtherInstances: true } : {}),
        })
        .pipe(Effect.timeoutOption(input.wait), Effect.orElseSucceed(Option.none));
      const scanCwd = input.scanCwd ?? cwd;
      const inventory = yield* registry.workspaceSkillInventory({
        instanceId: provider.instanceId,
        cwd,
        scanCwd,
      });
      const held =
        (yield* registry.getProviders).find(
          (candidate) => candidate.instanceId === provider.instanceId,
        )?.skills ?? provider.skills;
      const snapshot = inventory.outcome === "unsupported" ? undefined : inventory.snapshot;
      const skills =
        snapshot === undefined
          ? catalogStatusSkills(held, cwd)
          : snapshot.cwd === cwd && workspaceSnapshotScanDirectory(snapshot) === scanCwd
            ? snapshot.skills
            : withoutProjectSkills(snapshot.skills);
      const list = (status: ActivePromptCatalogInstanceList["status"]) => ({
        instanceId: provider.instanceId,
        status,
        skills,
      });
      if (inventory.outcome !== "unsupported" && inventory.retryAfterMs !== undefined) {
        return {
          ...list("pending"),
          retryAfterMs: inventory.retryAfterMs,
        };
      }
      switch (inventory.outcome) {
        case "unsupported":
          return list(skills.length === 0 ? "unsupported" : "ready");
        case "current":
          return list("ready");
        case "stale":
          return list("stale");
        case "scanning":
        case "missing":
          return list("pending");
        case "failed":
          return list("failed");
      }
    });

    const declaredManagedSkillRoots = Effect.fn("ActivePrompts.declaredManagedSkillRoots")(
      function* (cwd: string | null) {
        if (Option.isNone(instanceRegistry)) return [];
        return (yield* Effect.forEach(
          yield* instanceRegistry.value.listInstances,
          (instance) => instance.managedSkillRoots?.(cwd) ?? Effect.succeed([]),
        ))
          .flat()
          .map((root) => ({ ...root, directory: path.resolve(root.directory) }));
      },
    );

    const managedSkillRoots = Effect.fn("ActivePrompts.managedSkillRoots")(function* (
      cwd: string | null,
      maxEntries = Infinity,
    ) {
      const declared = yield* declaredManagedSkillRoots(cwd);
      const candidates =
        maxEntries === Infinity
          ? declared
          : [...new Map(declared.map((root) => [root.directory, root])).values()];
      const roots = yield* Effect.forEach(
        candidates.slice(0, maxEntries),
        (root) =>
          realPathThroughExisting(path, root.directory).pipe(
            Effect.map((real) => ({ ...root, real })),
          ),
        { concurrency: 8 },
      );
      return { roots, truncated: candidates.length > maxEntries };
    });

    // The file operation already traces these checks.
    const managedKindAtPath = Effect.fnUntraced(function* (
      roots: ReadonlyArray<{
        readonly directory: string;
        readonly real: ResolvedPath | null;
        readonly kind: ActivePromptManagedSkillKind;
      }>,
      file: string,
      real: ResolvedPath | null,
    ) {
      const lexical = path.resolve(file);
      for (const root of roots) {
        if (
          isWithinExactRoot(path, lexical, root.directory) ||
          (real !== null &&
            root.real !== null &&
            isWithinResolvedRoot(path, real, root.real, ignoreMissingPathCase))
        ) {
          return root.kind;
        }
        if (
          root.real === null ||
          !ignoreMissingPathCase ||
          !isWithinRoot(path, lexical, root.directory, true)
        ) {
          continue;
        }
        // A differently spelled managed root can contain a link leading out of it.
        const prefix = lexical.split(path.sep).slice(0, root.directory.split(path.sep).length);
        const alias = yield* realPathThroughExisting(path, prefix.join(path.sep));
        if (alias !== null && isWithinResolvedRoot(path, alias, root.real, ignoreMissingPathCase)) {
          return root.kind;
        }
      }
      return undefined;
    });

    /** Every enabled instance's list for the folder, read concurrently and merged by skill name. */
    const readCatalog = Effect.fn("ActivePrompts.readCatalog")(function* (input: {
      readonly cwd: string | null;
      readonly wait: Duration.Input;
      readonly refresh?: boolean;
    }) {
      const { cwd } = input;
      if (Option.isNone(providerRegistry)) return mergeActivePromptCatalog([], cwd);
      const registry = providerRegistry.value;
      const refresh = input.refresh === true;
      const enabled = (providers: ReadonlyArray<ServerProvider>) =>
        providers.filter((provider) => provider.enabled);
      if (cwd === null) {
        yield* Effect.forEach(
          enabled(yield* registry.getProviders),
          (provider) =>
            registry
              .refreshMachineSkills(provider.instanceId, refresh)
              .pipe(Effect.timeoutOption(input.wait)),
          { concurrency: "unbounded", discard: true },
        );
      }
      const providers = enabled(yield* registry.getProviders);
      const discovering = yield* discoveringInstances();
      const scanCwd = cwd === null ? undefined : yield* scanDirectory(cwd);
      const lists = yield* Effect.forEach(
        providers,
        (provider) =>
          catalogListFor({
            provider,
            cwd,
            scanCwd,
            discovers: discovering?.has(provider.instanceId),
            wait: input.wait,
            refresh,
          }),
        { concurrency: "unbounded" },
      );
      const skills = lists.flatMap((list) => list.skills);
      // Only same-name copies with different local locators need disk reads to merge aliases.
      const localByName = Map.groupBy(
        skills.filter((skill) => path.isAbsolute(skill.path)),
        (skill) => activePromptSkillKey(skill.name),
      );
      const possibleAliases = new Set(
        [...localByName.values()].flatMap((group) => {
          const locators = group.map((skill) => skill.path);
          return new Set(locators.map(activePromptLexicalCopyId)).size > 1 ? locators : [];
        }),
      );
      const resolved = yield* Effect.forEach(
        possibleAliases,
        (locator) =>
          locateSkillFile(locator).pipe(
            Effect.map(({ real }) => [locator, real] as const),
            Effect.option,
          ),
        { concurrency: 16 },
      );
      const realFiles = new Map(resolved.flatMap(Option.toArray));
      const catalog = mergeActivePromptCatalog(lists, cwd, (skill) => {
        const real = realFiles.get(skill.path);
        return real === undefined ? activePromptLexicalCopyId(skill.path) : `file:${real}`;
      });
      const roots = yield* declaredManagedSkillRoots(scanCwd ?? cwd);
      if (roots.length === 0) return catalog;
      return {
        ...catalog,
        skills: catalog.skills.map((skill) => ({
          ...skill,
          copies: skill.copies.map((copy) => {
            if (copy.managed !== undefined) return copy;
            // A listing inside a managed root may link out to another listing's ordinary file.
            const managed = roots.find((root) =>
              copy.listings.every(
                (listing) =>
                  path.isAbsolute(listing.path) &&
                  isWithinExactRoot(path, path.resolve(listing.path), root.directory),
              ),
            )?.kind;
            return managed === undefined ? copy : { ...copy, managed };
          }),
        })),
      };
    });

    const listSkills = Effect.fn("ActivePrompts.listSkills")(
      function* (input: ActivePromptListSkillsInput) {
        return yield* readCatalog({
          cwd: input.cwd,
          wait: input.waitForPending ? CATALOG_FOLLOW_UP_WAIT : CATALOG_SCAN_WAIT,
          refresh: input.refresh === true,
        });
      },
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Active prompt skills could not be listed.", { cause }).pipe(
              Effect.andThen(
                Effect.fail(
                  new ActivePromptSkillError({
                    code: "io_error",
                    detail: "The skills on this environment could not be listed.",
                  }),
                ),
              ),
            ),
      ),
    );

    const realPathOrNull = (file: string) => realPath(file).pipe(Effect.orElseSucceed(() => null));

    // The skill's own file, resolved through any links, and only when it is a regular file.
    const locateSkillFile = Effect.fn("ActivePrompts.locateSkillFile")(function* (
      skillPath: string,
    ) {
      if (isInternalCanonicalPath(path.resolve(skillPath))) {
        return yield* Effect.fail(`'${skillPath}' is managed by T3 Code.`);
      }
      const firstReal = yield* realPath(skillPath);
      if (isInternalCanonicalPath(firstReal)) {
        return yield* Effect.fail(`'${skillPath}' is managed by T3 Code.`);
      }
      const firstInfo = yield* fileSystem.stat(firstReal);
      if (firstInfo.type === "File") {
        return {
          file: skillPath,
          real: firstReal,
          fileId: skillFileId(firstReal, firstInfo),
          info: firstInfo,
        };
      }
      if (firstInfo.type !== "Directory") {
        return yield* Effect.fail(`'${skillPath}' is not a regular file.`);
      }
      const file = path.join(skillPath, "SKILL.md");
      if (isInternalCanonicalPath(path.resolve(file))) {
        return yield* Effect.fail(`'${file}' is managed by T3 Code.`);
      }
      const real = yield* realPath(file);
      if (isInternalCanonicalPath(real)) {
        return yield* Effect.fail(`'${file}' is managed by T3 Code.`);
      }
      const realInfo = yield* fileSystem.stat(real);
      if (realInfo.type !== "File") {
        return yield* Effect.fail(`'${file}' is not a regular file.`);
      }
      return { file, real, fileId: skillFileId(real, realInfo), info: realInfo };
    });

    const managementOfSkillFile = Effect.fn("ActivePrompts.managementOfSkillFile")(function* (
      skill: ServerProviderSkill,
      file: { readonly file: string; readonly real: string },
      cwd: string | null,
      maxEntries = Infinity,
    ) {
      const marked = activePromptManagedSkillKind(skill);
      if (marked !== undefined) return marked;
      const { roots, truncated: rootsTruncated } = yield* managedSkillRoots(cwd, maxEntries);
      const real = { path: file.real, missing: 0 };
      const atRoot = yield* managedKindAtPath(roots, file.file, real);
      if (atRoot !== undefined) return atRoot;
      if (rootsTruncated) return "builtIn" as const;
      if (Option.isNone(providerRegistry)) return undefined;

      const registry = providerRegistry.value;
      const held = (yield* registry.getProviders).flatMap((provider) => [
        provider.skills,
        ...(provider.workspaceSnapshots ?? []).map((snapshot) => snapshot.skills),
      ]);
      if (Option.isSome(instanceRegistry)) {
        for (const instance of yield* instanceRegistry.value.listInstances) {
          if (instance.machineSkillDiscovery === undefined) continue;
          const inventory = yield* registry.workspaceSkillInventory({
            instanceId: instance.instanceId,
            cwd: null,
          });
          if (inventory.outcome !== "unsupported" && inventory.machineSkills !== undefined) {
            held.push(inventory.machineSkills);
          }
        }
      }

      const managedLocators = new Map<string, ActivePromptManagedSkillKind>();
      let locatorsTruncated = false;
      for (const list of held) {
        for (const candidate of list) {
          const kind = activePromptManagedSkillKind(candidate);
          if (kind === undefined || !path.isAbsolute(candidate.path)) continue;
          if (managedLocators.has(candidate.path)) {
            if (kind === "plugin") managedLocators.set(candidate.path, kind);
          } else if (managedLocators.size < maxEntries) {
            managedLocators.set(candidate.path, kind);
          } else {
            locatorsTruncated = true;
          }
        }
      }
      let managed: ActivePromptManagedSkillKind | undefined;
      for (const [locator, kind] of managedLocators) {
        const candidate = yield* locateSkillFile(locator).pipe(Effect.option);
        if (
          Option.isNone(candidate) ||
          !isWithinExactRoot(path, file.real, path.dirname(candidate.value.real))
        ) {
          continue;
        }
        if (kind === "plugin") return kind;
        managed = kind;
      }
      return managed ?? (locatorsTruncated ? ("builtIn" as const) : undefined);
    });

    const readSkillFile = Effect.fn("ActivePrompts.readSkillFile")(function* (skillPath: string) {
      const lexical = path.resolve(skillPath);
      if (isInternalCanonicalPath(lexical)) {
        return yield* Effect.fail(`'${skillPath}' is managed by T3 Code.`);
      }
      let file = skillPath;
      let real = yield* realPath(skillPath);
      if (isInternalCanonicalPath(real)) {
        return yield* Effect.fail(`'${skillPath}' is managed by T3 Code.`);
      }
      const readOpened = yield* Effect.scoped(
        Effect.gen(function* () {
          const openOptions =
            internalPathGuard === undefined ? undefined : { guard: internalPathGuard };
          let opened = yield* openMediaFile(real, openOptions);
          if (opened === null) {
            // A provider skill entry can point to the skill folder instead of SKILL.md directly.
            const dirInfo = yield* fileSystem.stat(real).pipe(Effect.option);
            if (Option.isSome(dirInfo) && dirInfo.value.type === "Directory") {
              file = path.join(skillPath, "SKILL.md");
              if (isInternalCanonicalPath(path.resolve(file))) {
                return yield* Effect.fail(`'${file}' is managed by T3 Code.`);
              }
              real = yield* realPath(file);
              if (isInternalCanonicalPath(real)) {
                return yield* Effect.fail(`'${file}' is managed by T3 Code.`);
              }
              opened = yield* openMediaFile(real, openOptions);
            }
          }
          if (opened === null) {
            return yield* Effect.fail(`'${file}' is not available.`);
          }
          const bytes = yield* readMediaFileBytes(
            real,
            opened,
            ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES + 1,
          );
          return { bytes, fileId: skillFileIdFromStats(real, opened.info) };
        }),
      );
      const decoded = decodeSkillBytes(readOpened.bytes);
      return {
        file,
        real,
        fileId: readOpened.fileId,
        ...decoded,
        body: stripSkillFrontmatter(decoded.rawContent),
      };
    });

    /**
     * The first copy of a catalog entry a turn of `instanceId` can deliver, in delivery order, under
     * the name its provider lists it as. Only files the registry discovered are opened, never a
     * synthetic locator nor a file T3 manages; an empty file falls through to the next copy.
     */
    const readForeignCopy = Effect.fn("ActivePrompts.readForeignCopy")(function* (
      entry: ActivePromptListSkillsResult["skills"][number],
      instanceId: ProviderInstanceId,
    ) {
      let reason: string | undefined;
      for (const copy of activePromptCatalogDeliveryOrder(entry, instanceId)) {
        const listing = activePromptCopyListing(copy, instanceId);
        if (listing === undefined || !path.isAbsolute(listing.path)) continue;
        const read = yield* readSkillFile(listing.path).pipe(Effect.result);
        if (read._tag === "Failure") {
          reason = String(read.failure);
          continue;
        }
        if (isInternalCanonicalPath(read.success.real)) {
          reason = "is managed by T3 Code";
          continue;
        }
        if (read.success.body === "") {
          reason ??= "empty";
          continue;
        }
        return {
          prompt: { name: listing.name, path: read.success.file, body: read.success.body },
        } as const;
      }
      return { reason: reason ?? "missing or disabled" } as const;
    });

    // Changes when any enabled instance's held list for the folder may have.
    const inventoryOf = (providers: ReadonlyArray<ServerProvider>, cwd: string | null) =>
      providers
        .filter((provider) => provider.enabled)
        .map((provider) => {
          const snapshot =
            cwd === null
              ? undefined
              : provider.workspaceSnapshots?.find((candidate) => candidate.cwd === cwd);
          return [
            provider.instanceId,
            provider.checkedAt,
            snapshot?.checkedAt ?? "",
            isProviderSkillListPending(snapshot) ? "pending" : "",
            provider.workspaceRescannedAt ?? "",
          ].join("\0");
        })
        .join("\n");

    /**
     * Pins the turn's provider does not list at all, resolved from the lists other instances hold.
     * Old lists are used as they are and refreshed by the registry in the background; only an
     * instance holding no list for the folder is waited for, once until its lists change. Discovery
     * and reads share one budget, and what resolved before it ran out is kept.
     */
    const resolveForeign = Effect.fn("ActivePrompts.resolveForeign")(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string | null;
      readonly scanCwd: string | null;
      readonly names: ReadonlyArray<string>;
      readonly budget?: Duration.Duration;
    }) {
      const resolved = new Map<string, ResolvedActivePrompt>();
      const reasons = new Map<string, string>();
      if (input.names.length === 0 || Option.isNone(providerRegistry)) {
        for (const name of input.names) {
          reasons.set(activePromptSkillKey(name), "missing or disabled");
        }
        return { resolved, reasons };
      }
      const budget = input.budget ?? FOREIGN_RESOLUTION_BUDGET;
      if (Duration.toMillis(budget) <= 0) {
        for (const name of input.names) {
          reasons.set(activePromptSkillKey(name), "not resolved in time");
        }
        return { resolved, reasons };
      }
      const registry = providerRegistry.value;
      const { cwd, scanCwd } = input;
      const now = yield* Clock.currentTimeMillis;
      const held = yield* registry.getProviders;
      const heldInventory = inventoryOf(held, cwd);
      const missingKey = (key: string) => JSON.stringify([cwd, scanCwd, key]);
      const lookup = new Set<string>();
      for (const name of input.names) {
        const key = activePromptSkillKey(name);
        const known = missingPins.get(missingKey(key));
        if (known !== undefined && known.inventory === heldInventory && known.until > now) {
          reasons.set(key, "missing or disabled");
        } else {
          lookup.add(key);
        }
      }
      if (lookup.size === 0) return { resolved, reasons };

      const instanceKey = (instanceId: ProviderInstanceId) =>
        JSON.stringify([instanceId, cwd, scanCwd]);
      let providers = held;
      const discover = Effect.gen(function* () {
        if (cwd === null || scanCwd === null) return;
        const scan = (instanceId: ProviderInstanceId) =>
          registry.refreshWorkspaceSnapshot({
            instanceId,
            cwd,
            ...(scanCwd === cwd ? {} : { scanCwd }),
          });
        const discovering = yield* discoveringInstances();
        const cold: Array<ServerProvider> = [];
        for (const provider of held) {
          if (!provider.enabled || provider.instanceId === input.instanceId) continue;
          if (discovering !== undefined && !discovering.has(provider.instanceId)) continue;
          const snapshot = heldSnapshot(provider, cwd, scanCwd);
          const marker = provider.workspaceRescannedAt ?? "";
          if (
            snapshot === undefined &&
            coldWaits.get(instanceKey(provider.instanceId)) !== marker
          ) {
            coldWaits.set(instanceKey(provider.instanceId), marker);
            backgroundRefreshes.set(instanceKey(provider.instanceId), now);
            cold.push(provider);
            continue;
          }
          if (
            snapshot !== undefined &&
            !isProviderSkillListPending(snapshot) &&
            isProviderWorkspaceSnapshotCurrent(snapshot, now)
          ) {
            continue;
          }
          const last = backgroundRefreshes.get(instanceKey(provider.instanceId));
          if (last !== undefined && now - last < PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS) continue;
          backgroundRefreshes.set(instanceKey(provider.instanceId), now);
          yield* scan(provider.instanceId).pipe(Effect.ignore, Effect.forkIn(serviceScope));
        }
        if (cold.length === 0) return;
        // Claimed by the registry, so a scan outliving this wait still publishes its list.
        yield* Effect.forEach(cold, (provider) => scan(provider.instanceId).pipe(Effect.ignore), {
          concurrency: "unbounded",
          discard: true,
        }).pipe(Effect.timeoutOption(FIRST_LIST_WAIT));
        providers = yield* registry.getProviders;
      });
      const resolveAll = Effect.gen(function* () {
        yield* discover;
        const catalog = mergeActivePromptCatalog(
          providers
            .filter((provider) => provider.enabled && provider.instanceId !== input.instanceId)
            .map((provider) => ({
              instanceId: provider.instanceId,
              status: "ready" as const,
              skills: heldSkills(provider, cwd, scanCwd ?? undefined, now, true).filter((skill) =>
                lookup.has(activePromptSkillKey(skill.name)),
              ),
            })),
          cwd,
        );
        for (const key of lookup) {
          const entry = catalog.skills.find((skill) => activePromptSkillKey(skill.name) === key);
          if (entry === undefined) {
            reasons.set(key, "missing or disabled");
            continue;
          }
          const read = yield* readForeignCopy(entry, input.instanceId);
          if ("prompt" in read) resolved.set(key, read.prompt);
          else reasons.set(key, read.reason);
        }
      });
      const finished = yield* resolveAll.pipe(Effect.timeoutOption(budget));
      const inventory = inventoryOf(providers, cwd);
      const unsettled = providers.some((provider) => {
        if (!provider.enabled) return false;
        const snapshot = heldSnapshot(provider, cwd, scanCwd ?? undefined);
        return (
          isProviderSkillListPending(snapshot) ||
          (workspaceSnapshotSkillsSettleAt(snapshot) ?? 0) > now
        );
      });
      for (const key of lookup) {
        const reason = reasons.get(key);
        if (reason === "missing or disabled") {
          if (unsettled) {
            missingPins.delete(missingKey(key));
            reasons.set(key, "provider still discovering skills");
          } else {
            missingPins.set(missingKey(key), {
              inventory,
              until: now + PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS,
            });
          }
        } else if (reason === undefined && !resolved.has(key) && Option.isNone(finished)) {
          reasons.set(key, "not resolved in time");
        }
      }
      return { resolved, reasons };
    });

    // The turn's provider and what it lists for the folder, split by how each pin resolves.
    const ownListing = Effect.fn("ActivePrompts.ownListing")(function* (
      instanceId: ProviderInstanceId,
      cwd: string | null,
      pinned: ReadonlyArray<string>,
      useWarmTurnSnapshot = false,
    ) {
      let held:
        | {
            readonly provider: ServerProvider;
            readonly snapshot: NonNullable<ReturnType<typeof heldSnapshot>>;
            readonly now: number;
          }
        | undefined;
      if (useWarmTurnSnapshot && cwd !== null && Option.isSome(providerRegistry)) {
        const provider = (yield* providerRegistry.value.getProviders).find(
          (candidate) => candidate.enabled && candidate.instanceId === instanceId,
        );
        // Turn start has already restored its workspace; only a held checkout scan can bypass resolution.
        const snapshot = heldSnapshot(provider, cwd, cwd);
        if (provider && snapshot) {
          held = { provider, snapshot, now: yield* Clock.currentTimeMillis };
        }
      }
      const warm =
        held !== undefined &&
        !isProviderWorkspaceSnapshotPending(held.snapshot) &&
        isProviderWorkspaceSnapshotCurrent(held.snapshot, held.now);
      const pending = isProviderSkillListPending(held?.snapshot);
      const scanCwd =
        warm || pending || cwd === null || Option.isNone(providerRegistry)
          ? cwd
          : yield* scanDirectory(cwd);
      let listed: ReadonlyArray<ServerProviderSkill>;
      let pendingWaitMs = 0;
      if (held && warm) {
        listed = skillsWithMachineFallback(held.provider, held.snapshot, held.now);
      } else if (held && pending) {
        // A provisional list gets one short read out of the existing fallback budget.
        const { provider, snapshot, now } = held;
        const refreshed = yield* skillsFor(instanceId, cwd, scanCwd ?? undefined, true).pipe(
          Effect.timeoutOption(FIRST_LIST_WAIT),
        );
        listed = Option.getOrElse(refreshed, () =>
          skillsWithMachineFallback(provider, snapshot, now, true),
        );
        pendingWaitMs = (yield* Clock.currentTimeMillis) - now;
      } else {
        listed = yield* skillsFor(instanceId, cwd, scanCwd ?? undefined);
      }
      const enabled = activePromptSkillsByName(listed);
      const listedKeys = new Set(listed.map((skill) => activePromptSkillKey(skill.name)));
      // A name the provider lists only disabled stays off, so it is never looked up elsewhere.
      const absent = pinned.filter((name) => !listedKeys.has(activePromptSkillKey(name)));
      return { enabled, absent, scanCwd, pendingWaitMs };
    });

    const registeredWorkspace = Effect.fn("ActivePrompts.registeredWorkspace")(function* (
      cwd: string,
    ) {
      if (Option.isNone(knownWorkspaces)) return null;
      const lexical = path.resolve(cwd);
      // Match KnownWorkspaces' resolution before using the on-disk spelling for file checks.
      const registered = yield* fileSystem.realPath(lexical).pipe(Effect.option);
      if (Option.isNone(registered) || !(yield* knownWorkspaces.value.contains(registered.value)))
        return null;
      const real = yield* realPathOrNull(registered.value);
      return real === null ? null : { lexical, real };
    });

    const requireRegisteredWorkspace = Effect.fn("ActivePrompts.requireRegisteredWorkspace")(
      function* (cwd: string | null) {
        if (cwd === null) return null;
        const workspace = yield* registeredWorkspace(cwd);
        if (workspace === null) {
          return yield* new ActivePromptSkillError({
            code: "missing_workspace",
            detail: `'${cwd}' is not a registered project folder on this server.`,
          });
        }
        return workspace;
      },
    );

    // The same folder Claude skill discovery reads for this instance.
    const claudeConfigDirectory = Effect.fn("ActivePrompts.claudeConfigDirectory")(function* (
      instanceId: ProviderInstanceId,
      cwd: string | null,
    ) {
      const instance = (yield* currentSettings).providerInstances[instanceId];
      const homePath = (instance?.config as { readonly homePath?: unknown } | undefined)?.homePath;
      const home = Option.isSome(homeDirectory) ? homeDirectory.value : undefined;
      const inHome = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        home === undefined
          ? effect
          : effect.pipe(Effect.provideService(HostProcess.HomeDirectory, home));
      const environment = yield* inHome(
        mergeProviderInstanceEnvironment(instance?.environment, hostEnvironment),
      );
      return yield* inHome(
        resolveClaudeConfigDirPath(
          { homePath: typeof homePath === "string" ? homePath : "" },
          environment,
          cwd ?? undefined,
        ),
      ).pipe(Effect.provideService(Path.Path, path));
    });

    /**
     * Instances whose discovery reads this skills folder. `listing` lists a skill in it or has it
     * as the personal folder its creation roots and own Claude config resolve, so its machine list
     * may change too; `personal` is also every instance whose driver reports it as a personal root.
     */
    const instancesReadingFolder = Effect.fn("ActivePrompts.instancesReadingFolder")(function* (
      skillsFolder: string,
    ) {
      const listing = new Set<ProviderInstanceId>();
      const personal = new Set<ProviderInstanceId>();
      if (Option.isNone(providerRegistry)) return { listing, personal };
      const registry = providerRegistry.value;
      for (const provider of yield* registry.getProviders) {
        if (!provider.enabled) continue;
        const listed = [
          ...provider.skills,
          ...(provider.workspaceSnapshots ?? []).flatMap((snapshot) => snapshot.skills),
        ].some(
          (skill) => path.isAbsolute(skill.path) && isWithinRoot(path, skill.path, skillsFolder),
        );
        const roots = activePromptSkillCreationRoots(provider.driver);
        const root =
          roots === null
            ? null
            : roots.claudeConfig
              ? path.join(yield* claudeConfigDirectory(provider.instanceId, null), "skills")
              : Option.isSome(homeDirectory)
                ? path.join(homeDirectory.value, roots.user)
                : null;
        const ownRoot =
          root !== null && (yield* realPathThroughExisting(path, root))?.path === skillsFolder;
        if (ownRoot) personal.add(provider.instanceId);
        if (listed || ownRoot) listing.add(provider.instanceId);
      }
      for (const id of yield* registry.personalSkillReaders(skillsFolder)) personal.add(id);
      return { listing, personal };
    });

    /**
     * A project change stays with its checkout. A personal folder, even one inside a project such
     * as a home registered as one, feeds every folder of each instance reading it.
     */
    const refreshAfterMutation = Effect.fn("ActivePrompts.refreshAfterMutation")(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string | null;
      readonly changedFile: string;
      readonly workspace: { readonly real: string } | null;
    }) {
      if (Option.isNone(providerRegistry)) return;
      const registry = providerRegistry.value;
      const outside =
        input.workspace === null || !isWithinRoot(path, input.changedFile, input.workspace.real);
      const { listing, personal } = yield* instancesReadingFolder(
        path.dirname(path.dirname(input.changedFile)),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not find instances reading a skill folder.", { cause }).pipe(
            Effect.as({
              listing: new Set<ProviderInstanceId>(),
              personal: new Set<ProviderInstanceId>(),
            }),
          ),
        ),
      );
      if (outside || personal.size > 0) {
        if (outside) listing.add(input.instanceId);
        // Drivers that only report the root keep personal skills in folder catalogs alone.
        yield* Effect.forEach(listing, (id) => registry.refreshInstance(id).pipe(Effect.ignore), {
          concurrency: 4,
          discard: true,
        });
        yield* registry
          .invalidateWorkspaceCatalogs(new Set([...listing, ...personal]))
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not invalidate skill catalogs.", { cause }),
            ),
          );
      }
      if (input.cwd !== null) {
        yield* registry
          .refreshWorkspaceSnapshot({ instanceId: input.instanceId, cwd: input.cwd, fresh: true })
          .pipe(Effect.ignore);
      }
    });

    // Resolves trusted edit roots using a known driver without triggering provider discovery.
    const trustedRootsForDriver = Effect.fn("ActivePrompts.trustedRootsForDriver")(
      function* (input: {
        readonly instanceId: ProviderInstanceId;
        readonly driver: ProviderDriverKind | undefined;
        readonly workspace: { readonly lexical: string; readonly real: string } | null;
      }) {
        const roots: Array<{ readonly lexical: string; readonly real: string }> = [];
        if (input.workspace !== null) roots.push(input.workspace);
        if (Option.isSome(homeDirectory)) {
          const home = homeDirectory.value;
          const claudeConfig =
            activePromptSkillCreationRoots(input.driver)?.claudeConfig === true
              ? [yield* claudeConfigDirectory(input.instanceId, input.workspace?.lexical ?? null)]
              : [];
          for (const candidate of [home, ...claudeConfig]) {
            const real = yield* realPathOrNull(candidate);
            if (real !== null) roots.push({ lexical: path.resolve(candidate), real });
          }
        }
        return roots;
      },
    );

    // Folders whose skill files T3 may change: the selected registered project and personal ones.
    const trustedRoots = Effect.fn("ActivePrompts.trustedRoots")(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string | null;
      readonly workspace: { readonly lexical: string; readonly real: string } | null;
    }) {
      const provider = Option.isSome(homeDirectory)
        ? yield* providerFor(input.instanceId, input.cwd)
        : undefined;
      return yield* trustedRootsForDriver({
        instanceId: input.instanceId,
        driver: provider?.driver,
        workspace: input.workspace,
      });
    });

    const stateDirectory = Option.isSome(serverConfig)
      ? yield* realPathOrNull(serverConfig.value.stateDir)
      : null;

    /**
     * Why T3 may not change this skill file, or undefined when it may: the provider reported the
     * path, so a project skill must still resolve to a SKILL.md inside a trusted root. Server state,
     * including Library revisions, is changed through its own surfaces.
     */
    const changeRefusal = (input: {
      readonly real: string;
      readonly managed: ActivePromptManagedSkillKind | undefined;
      readonly roots: ReadonlyArray<{ readonly real: string }>;
    }) => {
      if (input.managed !== undefined) return "is managed by its provider";
      if (path.basename(input.real).toLowerCase() !== "skill.md") return "is not a SKILL.md file";
      if (!input.roots.some((root) => isWithinRoot(path, input.real, root.real))) {
        return "resolves outside this project and your personal folders";
      }
      if (stateDirectory !== null && isWithinExactRoot(path, input.real, stateDirectory)) {
        return "is managed by T3 Code";
      }
      if (isInternalCanonicalPath(input.real)) return "is managed by T3 Code";
      return undefined;
    };

    // Logs a thread's unavailable pins once per change, not at every turn or pull.
    const reportUnavailable = Effect.fnUntraced(function* (
      threadId: ThreadId,
      instanceId: ProviderInstanceId,
      unavailable: ReadonlyArray<{ readonly skill: string; readonly reason: string }>,
    ) {
      const report = unavailable.map(({ skill, reason }) => `${skill}: ${reason}`).join("\n");
      if (unavailable.length === 0) {
        reportedUnavailable.delete(threadId);
      } else if (reportedUnavailable.get(threadId) !== report) {
        reportedUnavailable.set(threadId, report);
        yield* Effect.logWarning("Active prompt skills are not available; skipping them.", {
          threadId,
          instanceId,
          unavailable,
        });
      }
    });

    const pullsItself = Effect.fn("ActivePrompts.pullsItself")(function* (
      instanceId: ProviderInstanceId,
      driver?: ProviderDriverKind,
    ) {
      if (driver !== undefined) return PULL_ONLY_DRIVERS.has(driver);
      if (Option.isNone(providerRegistry)) return false;
      const provider = (yield* providerRegistry.value.getProviders).find(
        (candidate) => candidate.instanceId === instanceId,
      );
      return provider !== undefined && PULL_ONLY_DRIVERS.has(provider.driver);
    });

    // Warms a cold pull-only provider in the background so its own 2 s pull does not scan cold.
    const warmPullProvider = Effect.fn("ActivePrompts.warmPullProvider")(function* (
      instanceId: ProviderInstanceId,
      cwd: string,
    ) {
      if (Option.isNone(providerRegistry)) return;
      const key = `${instanceId}\0${cwd}`;
      if (warmUpsInFlight.has(key)) return;
      const registry = providerRegistry.value;
      const provider = (yield* registry.getProviders).find(
        (candidate) => candidate.instanceId === instanceId,
      );
      if (
        provider === undefined ||
        !provider.enabled ||
        provider.workspaceSnapshots?.some((snapshot) => snapshot.cwd === cwd)
      ) {
        return;
      }
      const inventory = yield* registry.workspaceSkillInventory({ instanceId, cwd });
      if (
        inventory.outcome === "unsupported" ||
        inventory.outcome === "scanning" ||
        inventory.snapshot !== undefined
      ) {
        return;
      }
      if (warmUpsInFlight.has(key)) return;
      warmUpsInFlight.add(key);
      const run = Effect.gen(function* () {
        const scanCwd = yield* scanDirectory(cwd);
        yield* registry
          .refreshWorkspaceSnapshot({
            instanceId,
            cwd,
            ...(scanCwd === cwd ? {} : { scanCwd }),
          })
          .pipe(Effect.ignore);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            warmUpsInFlight.delete(key);
          }),
        ),
      );
      yield* Effect.forkIn(run, serviceScope, { startImmediately: true });
    });

    const selectionIssue = { skill: "Library", reason: "Library selection unavailable" };
    const render = Effect.fn("ActivePrompts.render")(function* (
      id: ThreadId,
      instance: ProviderInstanceId,
      prompts: ResolvedActivePrompt[],
      unavailable: Array<{ readonly skill: string; readonly reason: string }>,
      state: {
        selectionFailed: boolean;
        prompts: ReadonlyMap<string, ResolvedActivePrompt | undefined>;
      },
      report = true,
    ) {
      if (state.selectionFailed) unavailable.push(selectionIssue);
      const libraryFailure =
        state.selectionFailed || Array.from(state.prompts.values()).includes(undefined);
      if (libraryFailure && prompts.length === 0) {
        yield* reportUnavailable(id, instance, unavailable);
        return undefined;
      }
      const count = unavailable.length;
      const block = renderActivePromptsBlock(prompts, (skill) =>
        unavailable.push({ skill, reason: "total prompt budget exceeded" }),
      );
      if (report || libraryFailure || unavailable.length !== count)
        yield* reportUnavailable(id, instance, unavailable);
      return block;
    });

    const libraryOnly = (state: {
      pinned: readonly string[];
      prompts: ReadonlyMap<string, ResolvedActivePrompt | undefined>;
    }) => {
      const unavailable: Array<{ skill: string; reason: string }> = [];
      const prompts: ResolvedActivePrompt[] = [];
      for (const name of state.pinned) {
        const prompt = state.prompts.get(activePromptSkillKey(name));
        if (prompt) prompts.push(prompt);
        else unavailable.push({ skill: name, reason: "Library component unavailable" });
      }
      return { prompts, unavailable };
    };

    const forTurn = Effect.fn("ActivePrompts.forTurn")(function* (input: ActivePromptsTurnInput) {
      const state = yield* resolveEffectivePins({
        settings: yield* currentSettings,
        projectId: input.appThread.projectId,
        cwd: input.cwd,
        driver: input.driver,
        explicit: input.appThread.activePromptSkills,
        reset: input.appThread.activePromptsReset === true,
        conversationHasEarlierTurns: input.conversationHasEarlierTurns,
      });
      if (state.kind === "unavailable") {
        yield* reportUnavailable(input.appThread.id, input.instanceId, [selectionIssue]);
        return undefined;
      }
      if (state.kind === "none") return undefined;
      // Their extensions pull the full picture at each agent start; a block here would go unread.
      if (yield* pullsItself(input.instanceId, input.driver)) {
        if (state.kind === "active" && input.cwd !== null) {
          yield* warmPullProvider(input.instanceId, input.cwd);
        }
        return undefined;
      }
      // The threads a captain starts follow the pins; it only talks, and drops those it heard before.
      if (input.appThread.captain != null) {
        return input.conversationHasEarlierTurns ? renderActivePromptsBlock([]) : undefined;
      }
      if (state.kind === "revoke") return renderActivePromptsBlock([]);
      if (state.prompts.size === state.pinned.length) {
        const { prompts, unavailable } = libraryOnly(state);
        return yield* render(input.appThread.id, input.instanceId, prompts, unavailable, state);
      }
      const own = yield* ownListing(input.instanceId, input.cwd, state.pinned, true);
      const foreign = yield* resolveForeign({
        instanceId: input.instanceId,
        cwd: input.cwd,
        scanCwd: own.scanCwd,
        names: own.absent.filter((name) => !state.prompts.has(activePromptSkillKey(name))),
        budget: Duration.millis(
          Math.max(0, Duration.toMillis(FOREIGN_RESOLUTION_BUDGET) - own.pendingWaitMs),
        ),
      });
      const prompts: Array<ResolvedActivePrompt> = [];
      const unavailable: Array<{ readonly skill: string; readonly reason: string }> = [];
      // A skill discovered without a file: only the agent can read it, at its own pull.
      let leftToAgent = false;
      for (const name of state.pinned) {
        const key = activePromptSkillKey(name);
        if (state.prompts.has(key)) {
          const prompt = state.prompts.get(key);
          if (prompt) prompts.push(prompt);
          else unavailable.push({ skill: name, reason: "Library component unavailable" });
          continue;
        }
        const skill = own.enabled.get(key);
        if (skill === undefined) {
          const prompt = foreign.resolved.get(key);
          const reason = foreign.reasons.get(key) ?? "missing or disabled";
          if (prompt !== undefined) prompts.push(prompt);
          else if (reason !== "empty") unavailable.push({ skill: name, reason });
          continue;
        }
        if (!path.isAbsolute(skill.path)) {
          leftToAgent = true;
          continue;
        }
        const read = yield* readSkillFile(skill.path).pipe(Effect.result);
        if (read._tag === "Failure") {
          unavailable.push({ skill: name, reason: String(read.failure) });
          continue;
        }
        if (read.success.body === "") continue;
        prompts.push({ name: skill.name, path: read.success.file, body: read.success.body });
      }
      // The agent's pull reports the full picture, so this partial one leaves the log alone.
      return yield* render(
        input.appThread.id,
        input.instanceId,
        prompts,
        unavailable,
        state,
        !leftToAgent,
      );
    });

    const forThread = Effect.fn("ActivePrompts.forThread")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly instanceId: ProviderInstanceId;
        readonly driver?: ProviderDriverKind | undefined;
      }) {
        const startedAt = yield* Clock.currentTimeMillis;
        const appThread = yield* projections.getThread(input.threadId);
        const settings = yield* currentSettings;
        // The turn's cwd, as RuntimePolicy resolves it.
        const cwd =
          appThread.activePromptSkills?.length === 0 || !settings.activePromptsEnabled
            ? null
            : (appThread.worktreePath ??
              Option.getOrUndefined(yield* projects.get(appThread.projectId))?.workspaceRoot ??
              null);
        // The extensions rebuild the system prompt at each agent start, so nothing stale remains.
        const state = yield* resolveEffectivePins({
          settings,
          projectId: appThread.projectId,
          cwd,
          driver: input.driver,
          explicit: appThread.activePromptSkills,
          reset: appThread.activePromptsReset === true,
          conversationHasEarlierTurns: false,
        });
        if (state.kind === "unavailable") {
          yield* reportUnavailable(input.threadId, input.instanceId, [selectionIssue]);
          return undefined;
        }
        if (state.kind === "none") return undefined;
        if (state.kind === "revoke" || appThread.captain != null) return [];
        if (state.prompts.size === state.pinned.length) {
          const { prompts, unavailable } = libraryOnly(state);
          const block = yield* render(
            input.threadId,
            input.instanceId,
            prompts,
            unavailable,
            state,
          );
          return block === undefined ? undefined : prompts;
        }
        const own = yield* ownListing(input.instanceId, cwd, state.pinned);
        const elapsedMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt);
        const foreignBudgetMs = Math.min(
          Duration.toMillis(FOREIGN_RESOLUTION_BUDGET),
          Math.max(0, PULL_FOREIGN_DEADLINE_MS - elapsedMs),
        );
        const foreign = yield* resolveForeign({
          instanceId: input.instanceId,
          cwd,
          scanCwd: own.scanCwd,
          names: own.absent.filter((name) => !state.prompts.has(activePromptSkillKey(name))),
          budget: Duration.millis(foreignBudgetMs),
        });
        const entries: Array<string | ResolvedActivePrompt> = [];
        const unavailable: Array<{ readonly skill: string; readonly reason: string }> = [];
        for (const name of state.pinned) {
          const key = activePromptSkillKey(name);
          if (state.prompts.has(key)) {
            const prompt = state.prompts.get(key);
            if (prompt) entries.push(prompt);
            else unavailable.push({ skill: name, reason: "Library component unavailable" });
            continue;
          }
          const skill = own.enabled.get(key);
          if (skill !== undefined) {
            entries.push(skill.name);
            continue;
          }
          const prompt = foreign.resolved.get(key);
          const reason = foreign.reasons.get(key) ?? "missing or disabled";
          if (prompt !== undefined) {
            // Past this the renderer cuts the body anyway, with the same note.
            entries.push({
              ...prompt,
              body: prompt.body.slice(0, ACTIVE_PROMPT_SKILL_MAX_CHARS + 1),
            });
          } else if (reason !== "empty") {
            unavailable.push({ skill: name, reason });
          }
        }
        const block = yield* render(
          input.threadId,
          input.instanceId,
          entries.filter((entry) => typeof entry !== "string"),
          unavailable,
          state,
        );
        return block === undefined && entries.length === 0 ? undefined : entries;
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Active prompts could not be read for the thread.", { cause }).pipe(
          Effect.as(undefined),
        ),
      ),
    );

    const usesMachineSkillDiscovery = (instanceId: ProviderInstanceId) =>
      Option.isSome(instanceRegistry)
        ? Effect.map(instanceRegistry.value.listInstances, (instances) =>
            instances.some(
              (instance) =>
                instance.instanceId === instanceId && instance.machineSkillDiscovery !== undefined,
            ),
          )
        : Effect.succeed(false);

    const resolveExistingSkill = Effect.fn("ActivePrompts.resolveExistingSkill")(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly cwd: string | null;
      readonly skillName: string;
    }) {
      const machineRegistry =
        input.cwd === null && Option.isSome(providerRegistry) ? providerRegistry.value : undefined;
      if (machineRegistry !== undefined && (yield* usesMachineSkillDiscovery(input.instanceId))) {
        yield* machineRegistry.refreshMachineSkills(input.instanceId, false, false);
        const inventory = yield* machineRegistry.workspaceSkillInventory({
          instanceId: input.instanceId,
          cwd: null,
        });
        if (inventory.outcome !== "unsupported") {
          return activePromptSkillsByName(inventory.machineSkills ?? []).get(
            activePromptSkillKey(input.skillName),
          );
        }
      }
      const skills = activePromptSkillsByName(yield* skillsFor(input.instanceId, input.cwd));
      return skills.get(activePromptSkillKey(input.skillName));
    });

    const unavailableRead = (
      skill: ServerProviderSkill | undefined,
      name: string,
      reason: "missing" | "virtual" | "unreadable",
    ): ActivePromptReadSkillResult => ({
      found: skill !== undefined,
      name: skill?.name ?? name,
      ...(skill?.description !== undefined ? { description: skill.description } : {}),
      ...(skill?.scope !== undefined ? { scope: skill.scope } : {}),
      ...(skill !== undefined ? { path: skill.path } : {}),
      filePath: null,
      editable: false,
      deletable: false,
      rawContent: null,
      body: null,
      truncated: false,
      unavailableReason: reason,
    });

    const fileConflict = (name: string) =>
      new ActivePromptSkillError({
        code: "conflict",
        detail: `Skill '${name}' no longer resolves to the file shown. Reload it first.`,
      });

    // The skill a file RPC names, with its file located and checked against trusted roots.
    const resolveSkillForChange = Effect.fn("ActivePrompts.resolveSkillForChange")(
      function* (input: {
        readonly instanceId: ProviderInstanceId;
        readonly cwd: string | null;
        readonly skillName: string;
        readonly expectedFileId?: string | undefined;
      }) {
        const workspace = yield* requireRegisteredWorkspace(input.cwd);
        const skill = yield* resolveExistingSkill(input);
        if (skill === undefined) {
          if (input.expectedFileId !== undefined) return yield* fileConflict(input.skillName);
          return yield* new ActivePromptSkillError({
            code: "not_found",
            detail: `Skill '${input.skillName}' was not found for this provider.`,
          });
        }
        if (!path.isAbsolute(skill.path)) {
          return yield* new ActivePromptSkillError({
            code: "not_editable",
            detail: `Skill '${skill.name}' has no local file to change.`,
          });
        }
        const located = yield* locateSkillFile(skill.path).pipe(
          Effect.mapError((cause) =>
            input.expectedFileId !== undefined &&
            typeof cause !== "string" &&
            cause.reason._tag === "NotFound"
              ? fileConflict(skill.name)
              : new ActivePromptSkillError({
                  code: "io_error",
                  detail: `Could not locate file for skill '${skill.name}': ${String(cause)}`,
                }),
          ),
        );
        const roots = yield* trustedRoots({
          instanceId: input.instanceId,
          cwd: input.cwd,
          workspace,
        });
        const managed = yield* managementOfSkillFile(skill, located, input.cwd);
        const refusal = changeRefusal({ real: located.real, managed, roots });
        if (refusal !== undefined) {
          if (input.expectedFileId !== undefined && located.fileId !== input.expectedFileId) {
            return yield* fileConflict(skill.name);
          }
          return yield* new ActivePromptSkillError({
            code: "not_editable",
            detail: `Skill '${skill.name}' ${refusal}, so it cannot be changed here.`,
          });
        }
        return { skill, ...located, roots, workspace };
      },
    );

    const ioError = (detail: string) => (cause: unknown) =>
      new ActivePromptSkillError({ code: "io_error", detail: `${detail}: ${String(cause)}` });

    const readSkill = Effect.fn("ActivePrompts.readSkill")(function* (
      input: ActivePromptReadSkillInput,
    ) {
      const workspace = yield* requireRegisteredWorkspace(input.cwd);
      const skill = yield* resolveExistingSkill(input);
      if (skill === undefined) return unavailableRead(undefined, input.skillName, "missing");
      if (!path.isAbsolute(skill.path)) return unavailableRead(skill, skill.name, "virtual");
      const read = yield* Effect.gen(function* () {
        const located = yield* locateSkillFile(skill.path);
        const identity = mediaIdentityFromInfo(located.info);
        const opened = yield* openMediaFile(located.real, {
          ...(identity === undefined ? {} : { identity }),
          ...(internalPathGuard === undefined ? {} : { guard: internalPathGuard }),
        });
        if (opened === null || !sameSkillFileStats(located.info, opened.info)) {
          return yield* fileConflict(skill.name);
        }
        const bytes = yield* readMediaFileBytes(
          located.real,
          opened,
          ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES + 1,
        );
        const decoded = decodeSkillBytes(bytes);
        return {
          ...located,
          ...decoded,
          fileId: skillFileIdFromStats(located.real, opened.info),
          body: stripSkillFrontmatter(decoded.rawContent),
        };
      }).pipe(Effect.scoped, Effect.result);
      if (read._tag === "Failure" || isInternalCanonicalPath(read.success.real)) {
        return unavailableRead(skill, skill.name, "unreadable");
      }
      const file = read.success;
      const roots = yield* trustedRoots({
        instanceId: input.instanceId,
        cwd: input.cwd,
        workspace,
      });
      // What a turn delivers is shown even when T3 may not change it.
      const managed = yield* managementOfSkillFile(skill, file, input.cwd);
      const refusal = changeRefusal({ real: file.real, managed, roots });
      const editable = refusal === undefined && file.revision !== undefined;
      return {
        found: true,
        name: skill.name,
        ...(skill.description !== undefined ? { description: skill.description } : {}),
        ...(skill.scope !== undefined ? { scope: skill.scope } : {}),
        path: skill.path,
        filePath: file.file,
        ...(managed === undefined ? {} : { managed }),
        editable,
        deletable: editable && linkFreeWithinRoot(file, roots),
        rawContent: file.rawContent,
        body: file.body,
        truncated: file.truncated,
        ...(file.revision !== undefined ? { revision: file.revision } : {}),
        fileId: file.fileId,
      } satisfies ActivePromptReadSkillResult;
    });

    // Deleting through a link would remove a shared skill's source, so only a file reached without one.
    const linkFreeWithinRoot = (
      file: { readonly file: string; readonly real: string },
      roots: ReadonlyArray<{ readonly lexical: string; readonly real: string }>,
    ) => {
      const lexical = path.resolve(file.file);
      return roots.some(
        (root) =>
          isWithinRoot(path, lexical, root.lexical) &&
          path.relative(root.lexical, lexical) === path.relative(root.real, file.real),
      );
    };

    const decodeSkillNameOption = Schema.decodeUnknownOption(ActivePromptSkillName);

    const heldEditSkill = Effect.fn("ActivePrompts.heldEditSkill")(function* (
      input: EvaluateSkillEditContextInput,
    ) {
      if (Option.isNone(providerRegistry)) return undefined;
      const registry = providerRegistry.value;
      const { instanceId, cwd } = input;
      const provider = (yield* registry.getProviders).find((p) => p.instanceId === instanceId);
      if (provider?.enabled !== true || provider.driver !== input.driver) return undefined;

      let skills: ReadonlyArray<ServerProviderSkill>;
      if (cwd === null) {
        const discovers = yield* usesMachineSkillDiscovery(instanceId);
        const inventory = yield* registry.workspaceSkillInventory({ instanceId, cwd });
        if (discovers) {
          if (inventory.outcome !== "current" || inventory.machineSkills === undefined)
            return undefined;
          skills = inventory.machineSkills;
        } else {
          if (inventory.outcome !== "current" && inventory.outcome !== "unsupported")
            return undefined;
          skills = withoutProjectSkills(provider.skills);
        }
      } else {
        const scanCwd = yield* scanDirectory(cwd);
        if (scanCwd !== cwd) return undefined;
        const inventory = yield* registry.workspaceSkillInventory({ instanceId, cwd, scanCwd });
        if (inventory.outcome !== "current") return undefined;
        const snapshot = inventory.snapshot ?? heldSnapshot(provider, cwd, scanCwd);
        if (
          snapshot === undefined ||
          snapshot.cwd !== cwd ||
          workspaceSnapshotScanDirectory(snapshot) !== scanCwd ||
          isProviderSkillListPending(snapshot)
        )
          return undefined;
        skills = skillsWithMachineFallback(provider, snapshot, yield* Clock.currentTimeMillis);
      }
      return activePromptSkillsByName(skills).get(activePromptSkillKey(input.skillName));
    });

    const evaluateSkillEditContext = Effect.fn("ActivePrompts.evaluateSkillEditContext")(function* (
      input: EvaluateSkillEditContextInput,
    ) {
      const skill = yield* heldEditSkill(input);
      if (skill?.enabled !== true || !path.isAbsolute(skill.path)) return undefined;
      const decodedName = decodeSkillNameOption(skill.name);
      if (Option.isNone(decodedName)) return undefined;
      const locator = path.resolve(skill.path);
      if (locator !== input.file.file && path.join(locator, "SKILL.md") !== input.file.file)
        return undefined;
      const located = yield* locateSkillFile(skill.path).pipe(Effect.option);
      if (
        Option.isNone(located) ||
        located.value.real !== input.file.real ||
        path.resolve(located.value.file) !== input.file.file ||
        !sameSkillFile(input.file.info, located.value.info)
      )
        return undefined;

      const decoded = decodeSkillBytes(input.bytes);
      if (decoded.truncated || !decoded.validUtf8 || decoded.revision === undefined) {
        return undefined;
      }
      // C-7: TaskFolderStore checkouts outside KnownWorkspaces remain read-only preview in S1.
      const workspace = input.cwd === null ? null : yield* registeredWorkspace(input.cwd);
      if (input.cwd !== null && workspace === null) {
        return undefined;
      }
      const roots = yield* trustedRootsForDriver({
        instanceId: input.instanceId,
        driver: input.driver,
        workspace,
      });
      const managed = yield* managementOfSkillFile(
        skill,
        located.value,
        input.cwd,
        MAX_MANAGED_EDIT_CHECK_ENTRIES,
      );
      const refusal = changeRefusal({
        real: input.file.real,
        managed,
        roots,
      });
      if (refusal !== undefined) return undefined;
      return {
        instanceId: input.instanceId,
        skillName: decodedName.value,
        cwd: workspace === null ? null : workspace.lexical,
        fileId: skillFileId(input.file.real, input.file.info),
        revision: decoded.revision,
        canEdit: true,
        canDelete: linkFreeWithinRoot(located.value, roots),
      } satisfies SkillS0EditContext;
    });

    // Recheck the named file after disk I/O, before mutating its open handle.
    const requireSameFile = Effect.fn("ActivePrompts.requireSameFile")(function* (
      target: { readonly skill: ServerProviderSkill },
      expectedFileId: string,
    ) {
      const current = yield* locateSkillFile(target.skill.path).pipe(Effect.option);
      if (Option.isNone(current) || current.value.fileId !== expectedFileId) {
        return yield* fileConflict(target.skill.name);
      }
    });

    /**
     * Whether an enabled provider still lists the name after a delete, from the lists held now
     * and without scanning. Any list not current leaves it unknown, so a client keeps the pin.
     */
    const remainingAfterDelete = Effect.fn("ActivePrompts.remainingAfterDelete")(function* (
      cwd: string | null,
      name: string,
    ) {
      if (Option.isNone(providerRegistry)) return "unknown" as const;
      const registry = providerRegistry.value;
      const key = activePromptSkillKey(name);
      const now = yield* Clock.currentTimeMillis;
      const machineFolderInstances =
        cwd === null && Option.isSome(instanceRegistry)
          ? new Set(
              (yield* instanceRegistry.value.listInstances)
                .filter((instance) => instance.machineSkillDiscovery !== undefined)
                .map((instance) => instance.instanceId),
            )
          : undefined;
      let settled = true;
      for (const provider of yield* registry.getProviders) {
        if (!provider.enabled) continue;
        if (machineFolderInstances?.has(provider.instanceId)) {
          const inventory = yield* registry.workspaceSkillInventory({
            instanceId: provider.instanceId,
            cwd: null,
          });
          if (inventory.outcome === "unsupported") continue;
          if (activePromptSkillsByName(inventory.machineSkills ?? []).has(key))
            return "some" as const;
          if (inventory.outcome !== "current" || inventory.retryAfterMs !== undefined)
            settled = false;
          continue;
        }
        if (activePromptSkillsByName(heldSkills(provider, cwd, undefined, now)).has(key))
          return "some" as const;
        const inventory = yield* registry.workspaceSkillInventory({
          instanceId: provider.instanceId,
          cwd,
        });
        if (
          inventory.outcome !== "unsupported" &&
          (inventory.outcome !== "current" || inventory.retryAfterMs !== undefined)
        )
          settled = false;
      }
      return settled ? ("none" as const) : ("unknown" as const);
    });

    const writeSkill = Effect.fn("ActivePrompts.writeSkill")(function* (
      input: ActivePromptWriteSkillInput,
    ) {
      const bytes = utf8.encode(input.content);
      if (bytes.length > ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES) {
        return yield* new ActivePromptSkillError({
          code: "too_large",
          detail: `Skill files edited here are limited to ${ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES} bytes.`,
        });
      }
      const target = yield* resolveSkillForChange(input);
      yield* Effect.gen(function* () {
        yield* requireSameFile(target, input.expectedFileId ?? target.fileId);
        const readError = ioError(`Could not read '${target.file}'`);
        const writeError = ioError(`Failed to save '${target.file}'`);
        const identity = mediaIdentityFromInfo(target.info);
        const opened = yield* openWritableMediaFile(target.real, {
          mode: "existing",
          ...(identity === undefined ? {} : { identity }),
          ...(internalPathGuard === undefined ? {} : { guard: internalPathGuard }),
        }).pipe(
          Effect.mapError((error) => {
            const code =
              error.cause instanceof Error && "code" in error.cause
                ? (error.cause as { code?: unknown }).code
                : undefined;
            return code === "ENOENT" ? fileConflict(target.skill.name) : writeError(error.cause);
          }),
        );
        if (opened === null || !sameSkillFileStats(target.info, opened.info)) {
          return yield* fileConflict(target.skill.name);
        }
        const current = decodeSkillBytes(
          yield* Effect.tryPromise({
            try: () =>
              readHandleBytesBounded(opened.handle, ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES + 1),
            catch: readError,
          }),
        );
        if (current.truncated) {
          return yield* new ActivePromptSkillError({
            code: "too_large",
            detail: `'${target.file}' is larger than ${ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES} bytes; edit it in an editor.`,
          });
        }
        if (current.revision !== input.expectedRevision) {
          return yield* new ActivePromptSkillError({
            code: "conflict",
            detail: `'${target.file}' changed since it was opened. Reload it before saving.`,
          });
        }
        yield* requireSameFile(target, target.fileId);
        yield* Effect.tryPromise({
          try: () => writeHandleBytesAndTruncate(opened.handle, bytes),
          catch: writeError,
        });
      }).pipe(Effect.scoped, mutationLock.withPermits(1));
      yield* refreshAfterMutation({
        instanceId: input.instanceId,
        cwd: input.cwd,
        changedFile: target.real,
        workspace: target.workspace,
      });
      return {
        filePath: target.file,
        body: stripSkillFrontmatter(input.content),
        revision: revisionOf(bytes),
      } satisfies ActivePromptWriteSkillResult;
    });

    const createSkill = Effect.fn("ActivePrompts.createSkill")(function* (
      input: ActivePromptCreateSkillInput,
    ) {
      const name = activePromptSkillSlug(input.name);
      if (name === null) {
        return yield* new ActivePromptSkillError({
          code: "invalid_name",
          detail: "Use letters or numbers in the prompt name.",
        });
      }
      const workspace = yield* requireRegisteredWorkspace(input.cwd);
      const provider = yield* providerFor(input.instanceId, input.cwd);
      const creationRoots = activePromptSkillCreationRoots(provider?.driver);
      if (creationRoots === null) {
        return yield* new ActivePromptSkillError({
          code: "unsupported",
          detail: "T3 Code cannot create skills this provider discovers.",
        });
      }
      let root: { readonly lexical: string; readonly real: string };
      let skillsDirectory: string;
      if (input.scope === "project") {
        if (workspace === null) {
          return yield* new ActivePromptSkillError({
            code: "missing_workspace",
            detail: "A project folder is required to create a project skill.",
          });
        }
        root = workspace;
        skillsDirectory = path.join(workspace.lexical, creationRoots.project);
      } else {
        if (Option.isNone(homeDirectory)) {
          return yield* new ActivePromptSkillError({
            code: "io_error",
            detail: "Home directory is unavailable on this server.",
          });
        }
        const home = homeDirectory.value;
        const base = creationRoots.claudeConfig
          ? yield* claudeConfigDirectory(input.instanceId, workspace?.lexical ?? null)
          : home;
        const realBase = yield* realPathThroughExisting(path, base);
        if (realBase === null) {
          return yield* new ActivePromptSkillError({
            code: "io_error",
            detail: `'${base}' is unavailable on this server.`,
          });
        }
        root = { lexical: path.resolve(base), real: realBase.path };
        skillsDirectory = creationRoots.claudeConfig
          ? path.join(base, "skills")
          : path.join(home, creationRoots.user);
      }
      const targetDirectory = path.join(skillsDirectory, name);
      const targetFile = path.join(targetDirectory, "SKILL.md");
      const markdown = formatNewActivePromptSkillMarkdown({
        name,
        description: input.description,
        body: input.body,
      });
      const bytes = utf8.encode(markdown);
      if (bytes.length > ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES) {
        return yield* new ActivePromptSkillError({
          code: "too_large",
          detail: `Skill files created here are limited to ${ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES} bytes.`,
        });
      }
      // A linked folder on the way could place the skill elsewhere; check before and after creating it.
      const { roots: managedRoots } = yield* managedSkillRoots(input.cwd);
      const outsideRoot = Effect.fnUntraced(function* (directory: string) {
        const real = yield* realPathThroughExisting(path, directory);
        return (
          real === null ||
          !isWithinRoot(path, real.path, root.real) ||
          (yield* managedKindAtPath(managedRoots, directory, real)) !== undefined ||
          (stateDirectory !== null &&
            isWithinResolvedRoot(
              path,
              real,
              { path: stateDirectory, missing: 0 },
              ignoreMissingPathCase,
            )) ||
          isInternalCanonicalPath(path.resolve(directory)) ||
          (internalPathGuard !== undefined && internalPathGuard.isProtectedResolvedPath(real))
        );
      });
      const refuseLocation = new ActivePromptSkillError({
        code: "not_editable",
        detail: `Cannot create a skill at '${targetFile}'.`,
      });
      yield* Effect.gen(function* () {
        if (yield* outsideRoot(targetDirectory)) return yield* refuseLocation;
        const resolvedDirectory = yield* realPathThroughExisting(path, targetDirectory);
        if (resolvedDirectory === null) return yield* refuseLocation;
        const canonicalTargetFile = path.join(resolvedDirectory.path, "SKILL.md");
        const created = yield* createExclusiveFileInCheckedDirectory(canonicalTargetFile, bytes, {
          ...(internalPathGuard === undefined ? {} : { guard: internalPathGuard }),
          validatePath: (candidate) =>
            (isWithinRoot(path, candidate, root.real) ||
              (candidate !== canonicalTargetFile && isWithinRoot(path, root.real, candidate))) &&
            (stateDirectory === null ||
              !isWithinResolvedRoot(
                path,
                { path: candidate, missing: 0 },
                { path: stateDirectory, missing: 0 },
                ignoreMissingPathCase,
              )),
          mode: 0o644,
        }).pipe(
          Effect.mapError((error) => ioError(`Failed to create '${targetFile}'`)(error.cause)),
        );

        if (created.status === "created") return;
        if (created.status === "exists") {
          return yield* new ActivePromptSkillError({
            code: "already_exists",
            detail: `A skill already exists at '${targetFile}'.`,
          });
        }
        if (created.status === "refused") return yield* refuseLocation;

        // Fallback on Windows or when the native addon is unavailable.
        if (
          internalPathGuard !== undefined &&
          (internalPathGuard.isProtectedMutationParentPath(targetDirectory) ||
            internalPathGuard.isProtectedMutationParentPath(path.dirname(targetDirectory)))
        ) {
          return yield* refuseLocation;
        }
        yield* fileSystem
          .makeDirectory(targetDirectory, { recursive: true })
          .pipe(Effect.mapError(ioError(`Failed to create '${targetDirectory}'`)));
        if (yield* outsideRoot(targetDirectory)) return yield* refuseLocation;
        yield* fileSystem.writeFile(targetFile, bytes, { flag: "wx" }).pipe(
          Effect.mapError((cause) =>
            cause.reason._tag === "AlreadyExists"
              ? new ActivePromptSkillError({
                  code: "already_exists",
                  detail: `A skill already exists at '${targetFile}'.`,
                })
              : ioError(`Failed to create '${targetFile}'`)(cause),
          ),
        );
      }).pipe(mutationLock.withPermits(1));
      yield* refreshAfterMutation({
        instanceId: input.instanceId,
        cwd: input.cwd,
        changedFile: (yield* realPathThroughExisting(path, targetFile))?.path ?? targetFile,
        workspace,
      });
      const discovered = yield* resolveExistingSkill({
        instanceId: input.instanceId,
        cwd: input.cwd,
        skillName: name,
      });
      return {
        name,
        filePath: targetFile,
        scope: input.scope,
        discovered: discovered !== undefined,
      } satisfies ActivePromptCreateSkillResult;
    });

    const deleteSkill = Effect.fn("ActivePrompts.deleteSkill")(function* (
      input: ActivePromptDeleteSkillInput,
    ) {
      const target = yield* resolveSkillForChange(input);
      yield* Effect.gen(function* () {
        const conflict = fileConflict(target.skill.name);
        if (!linkFreeWithinRoot(target, target.roots)) {
          if (input.expectedFileId !== undefined && target.fileId !== input.expectedFileId) {
            return yield* conflict;
          }
          return yield* new ActivePromptSkillError({
            code: "not_editable",
            detail: `Skill '${target.skill.name}' is linked from elsewhere; remove the link or delete its source directly.`,
          });
        }
        const readError = ioError(`Could not read '${target.file}'`);
        const removeError = ioError(`Failed to delete '${target.file}'`);
        const entryError = (cause: PlatformError.PlatformError) =>
          cause.reason._tag === "NotFound" ? conflict : removeError(cause);
        let verifiedStats: NodeFS.BigIntStats | undefined;
        let fileId = target.fileId;
        if (input.expectedRevision !== undefined) {
          const identity = mediaIdentityFromInfo(target.info);
          const opened = yield* openMediaFile(target.real, {
            ...(identity === undefined ? {} : { identity }),
            ...(internalPathGuard === undefined ? {} : { guard: internalPathGuard }),
          }).pipe(
            Effect.mapError((error) => {
              const code =
                error.cause instanceof Error && "code" in error.cause
                  ? (error.cause as { code?: unknown }).code
                  : undefined;
              return code === "ENOENT" ? conflict : readError(error.cause);
            }),
          );
          if (opened === null || !sameSkillFileStats(target.info, opened.info)) {
            return yield* conflict;
          }
          verifiedStats = opened.info;
          fileId = skillFileIdFromStats(target.real, opened.info);
          const current = decodeSkillBytes(
            yield* readMediaFileBytes(
              target.real,
              opened,
              ACTIVE_PROMPT_SKILL_CONTENT_MAX_BYTES + 1,
            ).pipe(Effect.mapError(readError)),
          );
          if (current.truncated || current.revision !== input.expectedRevision) {
            return yield* new ActivePromptSkillError({
              code: "conflict",
              detail: `'${target.file}' changed since it was opened. Reload it before deleting.`,
            });
          }
        }
        if (input.expectedFileId !== undefined && fileId !== input.expectedFileId) {
          return yield* conflict;
        }
        const targetIno = Option.getOrUndefined(target.info.ino);
        const expectedStat =
          verifiedStats !== undefined
            ? {
                dev: verifiedStats.dev,
                ino: verifiedStats.ino,
                size: verifiedStats.size,
                mtimeNs: verifiedStats.mtimeNs,
              }
            : targetIno !== undefined
              ? { dev: BigInt(target.info.dev), ino: targetIno }
              : undefined;
        const parentDirectory = path.dirname(target.real);
        const unlinked = yield* unlinkInCheckedDirectory(target.real, {
          ...(internalPathGuard === undefined ? {} : { guard: internalPathGuard }),
          kind: "file",
          ...(expectedStat === undefined ? {} : { expectedStat }),
        }).pipe(Effect.mapError((error) => removeError(error.cause)));

        if (unlinked.status === "removed") {
          // Only the `<skills>/<name>/` folder a skill owns, never a skills root itself.
          if (path.basename(path.dirname(parentDirectory)) === "skills") {
            yield* unlinkInCheckedDirectory(parentDirectory, {
              ...(internalPathGuard === undefined ? {} : { guard: internalPathGuard }),
              kind: "directory",
            }).pipe(Effect.ignore);
          }
          return;
        }
        if (unlinked.status !== "unsupported") {
          return yield* conflict;
        }

        // Fallback on Windows or when the native addon is unavailable.
        const real = yield* realPath(target.file).pipe(Effect.mapError(entryError));
        if (
          real !== target.real ||
          (yield* isInternalPath(real)) ||
          (internalPathGuard !== undefined &&
            internalPathGuard.isProtectedMutationParentPath(parentDirectory))
        ) {
          return yield* conflict;
        }
        const entry = yield* fileSystem.lstat(target.real).pipe(Effect.mapError(entryError));
        const nativeLstat = yield* Effect.tryPromise({
          try: () => NodeFSP.lstat(target.real, { bigint: true }),
          catch: () => conflict,
        });
        if (
          !sameSkillFile(target.info, entry) ||
          (verifiedStats !== undefined &&
            (!sameSkillFileStats(entry, verifiedStats) ||
              nativeLstat.size !== verifiedStats.size ||
              nativeLstat.mtimeNs !== verifiedStats.mtimeNs))
        ) {
          return yield* conflict;
        }
        // An external change can still race the final stat and unlink.
        yield* fileSystem.remove(target.real).pipe(Effect.mapError(entryError));
        // Only the `<skills>/<name>/` folder a skill owns, never a skills root itself.
        if (path.basename(path.dirname(parentDirectory)) !== "skills") return;
        yield* removeEmptyDirectory(parentDirectory).pipe(Effect.ignore);
      }).pipe(Effect.scoped, mutationLock.withPermits(1));
      yield* refreshAfterMutation({
        instanceId: input.instanceId,
        cwd: input.cwd,
        changedFile: target.real,
        workspace: target.workspace,
      });
      const remaining = yield* remainingAfterDelete(input.cwd, target.skill.name).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not tell what still lists a deleted skill.", { cause }).pipe(
            Effect.as("unknown" as const),
          ),
        ),
      );
      return {
        deleted: true,
        filePath: target.file,
        remaining,
      } satisfies ActivePromptDeleteSkillResult;
    });

    return ActivePrompts.of({
      forTurn,
      forThread,
      listSkills,
      readSkill,
      evaluateSkillEditContext,
      writeSkill,
      createSkill,
      deleteSkill,
    });
  }),
);

export const layerEmpty = Layer.succeed(
  ActivePrompts,
  ActivePrompts.of({
    forTurn: Effect.fn("ActivePrompts.forTurn")(function () {
      return Effect.undefined;
    }),
    forThread: Effect.fn("ActivePrompts.forThread")(function () {
      return Effect.undefined;
    }),
    listSkills: Effect.fn("ActivePrompts.listSkills")(function (input) {
      return Effect.succeed(mergeActivePromptCatalog([], input.cwd));
    }),
    readSkill: Effect.fn("ActivePrompts.readSkill")(function (input) {
      return Effect.succeed({
        found: false,
        name: input.skillName,
        filePath: null,
        editable: false,
        deletable: false,
        rawContent: null,
        body: null,
        truncated: false,
        unavailableReason: "missing",
      });
    }),
    evaluateSkillEditContext: Effect.fn("ActivePrompts.evaluateSkillEditContext")(function () {
      return Effect.undefined;
    }),
    writeSkill: Effect.fn("ActivePrompts.writeSkill")(function () {
      return Effect.fail(
        new ActivePromptSkillError({
          code: "not_editable",
          detail: "Active prompts are unavailable.",
        }),
      );
    }),
    createSkill: Effect.fn("ActivePrompts.createSkill")(function () {
      return Effect.fail(
        new ActivePromptSkillError({
          code: "not_editable",
          detail: "Active prompts are unavailable.",
        }),
      );
    }),
    deleteSkill: Effect.fn("ActivePrompts.deleteSkill")(function () {
      return Effect.fail(
        new ActivePromptSkillError({
          code: "not_editable",
          detail: "Active prompts are unavailable.",
        }),
      );
    }),
  }),
);
