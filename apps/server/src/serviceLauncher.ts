// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off
// The launcher must survive unloadable server versions; use Node built-ins without Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import {
  decidePendingServiceUpdate,
  type ActiveServiceStartFacts,
  type PendingUpdateDecision,
  type PendingUpdateFacts,
  type ServiceLayoutProof,
} from "./cloud/pendingServiceUpdateDecision.ts";
import {
  abortServiceSubprocess,
  inspectPinnedServiceExecutable,
  readLauncherGuard,
  LAUNCHER_GUARD_ARGS,
  readRuntimeCapabilities,
  runtimeCanReadSecretStore,
  readServicePreflightResult,
  RUNTIME_CAPABILITIES_ARGS,
  runServiceArtifactProbe,
  SERVICE_CAPABILITIES_TIMEOUT_MS,
  SERVICE_PREFLIGHT_TIMEOUT_MS,
  serviceExecutableMatches,
  servicePreflightArgs,
} from "./cloud/serviceArtifactProbe.ts";
import {
  acquireLiveServiceLayout,
  acquireServiceLayout,
  physicalServiceDatabaseDirectory,
  readServiceLayout,
  serviceHomePathBlocker,
  serviceLayoutMessage,
  SERVICE_PENDING_LAYOUT_MESSAGE,
} from "./cloud/serviceLayoutAdmission.ts";
import { acquireServiceSelectionLock } from "./cloud/serviceSelectionLock.ts";
import {
  inspectRegularServiceFile,
  readSmallServiceFile,
  replaceFileDurably,
  syncDirectory,
  syncFile,
} from "./cloud/serviceFiles.ts";
import {
  captureServiceSnapshot,
  databaseBackupDir,
  databaseBackupFile,
  DATABASE_FILE_SUFFIXES,
  inspectServiceDatabase,
  inspectServiceSnapshot,
  restoreMarkerPath,
  restoreServiceSnapshot,
  samePendingServiceUpdate,
  sameServiceDatabase,
  inspectStagedServiceFile,
  type StagedServiceFile,
  type ServiceDatabaseTarget,
} from "./cloud/serviceUpdateDatabase.ts";
import {
  clearServiceUpdateFence,
  describeServiceUpdateFenceRemoval,
  expectedServiceUpdateFencePath,
  publishServiceUpdateFence,
  readServiceUpdateFence,
  sameServiceUpdateFence,
  serviceDatabaseDirectories,
  ServiceUpdateFenceReadError,
  serviceUpdateFencePath,
  SERVICE_PREFLIGHT_UPDATE_ID_ENV,
} from "./cloud/serviceUpdateFence.ts";
import { isNoCopyOnWrite, markNoCopyOnWrite } from "./noCopyOnWrite.ts";

import type {
  PendingServiceUpdate,
  ServiceLauncherChildMessage,
  ServiceLauncherContext,
  ServiceLauncherParentMessage,
  ServiceState,
  ServiceUpdateRecord,
} from "./cloud/serviceProtocol.ts";
import {
  compareExactServiceVersions,
  decodeServiceLauncherChildMessage,
  isExactServiceVersion,
  parseLegacyServiceState,
  decodeServiceUnit,
  disabledServiceTask,
  encodeServiceTask,
  parseServiceState,
  serviceTaskIsDisabled,
  serviceUnitBaseDirOf,
  serviceUnitLogPathOf,
  SERVICE_ENV_FILE,
  SERVICE_LAUNCHER_LOCK_FILE,
  SERVICE_SERVING_LOCK_FILE,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_STATE_FILE,
  SERVICE_UPDATE_REQUEST_WAIT_MS,
  serviceUpdateRequestClock,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STOP_MARKER_FILE,
  SERVICE_UNIT_ENV,
  systemdUnitDirectoryOf,
} from "./cloud/serviceProtocol.ts";
import {
  legacyOwnerStartedBeforeRecord,
  legacyOwnerStartTimeCommand,
} from "./legacyServerOwner.ts";

const HANDOFF_DELAY_MS = 2_000;
const UPDATE_REPLY_WINDOW_MS = 1_000;
/**
 * Migrations count toward it and can scale with the database: tens of GB on a cold page cache
 * take minutes. A missed window rolls back the database, so the next attempt pays the same cost.
 */
const PREPARED_TIMEOUT_MS = 30 * 60_000;
const TERMINATE_GRACE_MS = 5_000;
// Keep SQLite startup and journaling from turning a full filesystem into a restart loop.
const MIN_SERVICE_START_FREE_BYTES = 64 * 1024 ** 2;
const DISK_SPACE_RETRY_MS = 30_000;
// A replacement started by a handoff waits up to two minutes for the stopping launcher.
const LOCK_RETRY_MS = 500;
const LOCK_ATTEMPTS = 240;
// Match contracts' SERVER_EXIT_CODE_STATE_DIR_OWNED and SERVER_EXIT_CODE_SECRET_STORE_MAINTENANCE without depending on Effect.
const STATE_DIR_OWNED_EXIT_CODE = 78;
const SECRET_STORE_MAINTENANCE_EXIT_CODE = 79;
const STATE_DIR_OWNER_POLL_MS = 30_000;
const MAINTENANCE_PARK_KEEPALIVE_MS = 60 * 60_000;

type TerminalStatus = "committed" | "rolled-back" | "failed";
type ChildRole = "active" | "trial";

interface ManagedChild {
  readonly version: string;
  role: ChildRole;
  readonly process: NodeChildProcess.ChildProcess;
  maintenanceReason?: string;
}

const runtimePaths = (baseDir: string, version: string) => {
  const versionDir = NodePath.join(baseDir, "runtime", "versions", version);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const executableName = process.platform === "win32" ? "t3.exe" : "t3";
  return {
    versionDir,
    entryPath: NodePath.join(versionDir, executableName),
    sentinelPath: NodePath.join(versionDir, ".install-complete"),
  };
};

const runtimeSpawnArguments = (paths: ReturnType<typeof runtimePaths>) => ({
  command: paths.entryPath,
  args: ["serve"],
});

function isRegularFile(fd: number): boolean {
  try {
    return NodeFS.fstatSync(fd).isFile();
  } catch {
    return false;
  }
}

const MAX_PENDING_OUTPUT_BYTES = 8 * 1024 * 1024;

/**
 * Node writes to a regular file synchronously, so a server whose output is the log file freezes
 * while the filesystem stalls one append. It gets a pipe instead, drained here without backpressure;
 * output beyond the cap is dropped while a write is stuck.
 */
function appendOutput(source: NodeJS.ReadableStream, fd: number): void {
  let pending: Array<Buffer> = [];
  let pendingBytes = 0;
  let writing = false;
  const flush = (): void => {
    writing = pending.length > 0;
    if (!writing) return;
    const chunk = Buffer.concat(pending, pendingBytes);
    pending = [];
    pendingBytes = 0;
    // Best effort, like the launcher's own diagnostics: a failed append drops that output.
    NodeFS.write(fd, chunk, flush);
  };
  source.on("data", (chunk: Buffer) => {
    if (pendingBytes + chunk.length > MAX_PENDING_OUTPUT_BYTES) return;
    pending.push(chunk);
    pendingBytes += chunk.length;
    if (!writing) flush();
  });
}

/**
 * The unit or launch agent that `t3 service install` wrote. Its program names
 * the runtime that ran the install, and a remote update never replaces it, so
 * after a commit the launcher points it at the committed runtime. Otherwise the
 * next start lands on a runtime that nothing in the service state records.
 */
export interface ServiceUnit {
  readonly path: string;
  /** systemd and Task Scheduler keep a loaded copy; launchd re-reads the plist at bootstrap. */
  readonly reload: () => Promise<void>;
}

const runSchtasks = (...args: ReadonlyArray<string>) =>
  NodeUtil.promisify(NodeChildProcess.execFile)("schtasks", args, {
    windowsHide: true,
    timeout: 30_000,
  });

export const serviceTaskRegistrationPath = (unitPath: string) => `${unitPath}.registration`;

/**
 * Registering replaces the task, so one the CLI disabled to keep the service stopped is
 * registered disabled. Serialize Task Scheduler changes separately from unit publication.
 */
export async function registerServiceTask(
  unitPath: string,
  taskName: string,
  schtasks: (...args: ReadonlyArray<string>) => Promise<{ readonly stdout: string }> = runSchtasks,
): Promise<void> {
  const release = await acquireServiceSelectionLock(serviceTaskRegistrationPath(unitPath));
  try {
    const register = (xmlPath: string) =>
      schtasks("/Create", "/XML", xmlPath, "/TN", taskName, "/F");
    const registered = await schtasks("/Query", "/TN", taskName, "/XML");
    if (!serviceTaskIsDisabled(registered.stdout)) {
      await register(unitPath);
      return;
    }
    const disabledPath = `${unitPath}.${process.pid}.disabled`;
    try {
      const unit = decodeServiceUnit(await NodeFSP.readFile(unitPath));
      await NodeFSP.writeFile(disabledPath, encodeServiceTask(disabledServiceTask(unit)));
      await register(disabledPath);
    } finally {
      await NodeFSP.rm(disabledPath, { force: true });
    }
  } finally {
    release();
  }
}

// The manager's environment can differ from the one it gives services (environment.d).
async function readSystemdUnitDirectory(): Promise<string | undefined> {
  try {
    const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
      "busctl",
      [
        "--user",
        "--json=short",
        "get-property",
        "org.freedesktop.systemd1",
        "/org/freedesktop/systemd1",
        "org.freedesktop.systemd1.Manager",
        "UnitPath",
      ],
      { timeout: 5_000 },
    );
    const { data } = JSON.parse(stdout) as { readonly data?: unknown };
    return Array.isArray(data) && data.every((entry) => typeof entry === "string")
      ? systemdUnitDirectoryOf(data)
      : undefined;
  } catch {
    return undefined;
  }
}

async function serviceUnitFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ServiceUnit | undefined> {
  const unitName = env[SERVICE_UNIT_ENV]?.trim();
  if (!unitName) return undefined;
  if (unitName.endsWith(".xml")) {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (!localAppData) return undefined;
    const path = NodePath.win32.join(localAppData, "t3code", unitName);
    const taskName = serviceTaskName(env.USERDOMAIN ?? "", env.USERNAME ?? "");
    return { path, reload: () => registerServiceTask(path, taskName) };
  }
  const home = env.HOME?.trim();
  if (!home) return undefined;
  if (unitName.endsWith(".plist")) {
    return {
      path: NodePath.join(home, "Library", "LaunchAgents", unitName),
      reload: () => Promise.resolve(),
    };
  }
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  const unitDir =
    (await readSystemdUnitDirectory()) ??
    NodePath.join(
      xdgConfigHome && NodePath.isAbsolute(xdgConfigHome)
        ? xdgConfigHome
        : NodePath.join(home, ".config"),
      "systemd",
      "user",
    );
  return {
    path: NodePath.join(unitDir, unitName),
    reload: () =>
      new Promise((resolve, reject) => {
        NodeChildProcess.spawn("systemctl", ["--user", "daemon-reload"], {
          stdio: "ignore",
          timeout: 30_000,
        })
          .once("error", reject)
          .once("exit", (code, signal) =>
            code === 0
              ? resolve()
              : reject(new Error(`systemctl --user daemon-reload exited with ${code ?? signal}`)),
          );
      }),
  };
}

// systemd's ExecStart value, or the plist string or task argument before __service-launcher.
// Only the version segment changes, so quoted or escaped paths stay as rendered.
// The launch agent's PATH names a versions directory without the executable; leave it.
const SERVICE_UNIT_PROGRAMS = [
  /^(ExecStart=.*?[\\/]runtime[\\/]versions[\\/])([^\\/\s"]+)([\\/]t3)(?=["\s])/m,
  /(<string>[^<]*?[\\/]runtime[\\/]versions[\\/])([^\\/<]+)([\\/]t3<\/string>\s*<string>__service-launcher<\/string>)/,
  /(<Arguments>--headless "[^"<]*?[\\/]runtime[\\/]versions[\\/])([^\\/"<]+)([\\/]t3\.exe" "__service-launcher")/,
] as const;

/**
 * The unit contents with their program pointed at `version`'s runtime. A unit
 * already at that version or a newer one is returned unchanged: `t3 update`
 * may have repointed it to a later version while this commit was in flight.
 */
function repointServiceUnit(contents: string, version: string): string {
  for (const program of SERVICE_UNIT_PROGRAMS) {
    const match = program.exec(contents);
    if (match === null) continue;
    const [, prefix = "", current = "", suffix = ""] = match;
    if (isExactServiceVersion(current) && compareExactServiceVersions(current, version) >= 0) {
      return contents;
    }
    return contents.replace(program, () => `${prefix}${version}${suffix}`);
  }
  return contents;
}

const SERVICE_LOG_MAX_BYTES = 10 * 1024 * 1024;
const SERVICE_LOG_CHECK_INTERVAL_MS = 10 * 60_000;

/**
 * The service manager holds the log open for appending, so it is copied aside and emptied in
 * place rather than renamed. The copy is best effort: on a full disk the truncate frees space.
 */
async function boundServiceLog(logPath: string): Promise<void> {
  const size = await NodeFSP.stat(logPath).then(
    (stats) => stats.size,
    () => 0,
  );
  if (size <= SERVICE_LOG_MAX_BYTES) return;
  const archivePath = `${logPath}.1`;
  const pendingArchivePath = `${archivePath}.tmp`;
  await NodeFSP.copyFile(logPath, pendingArchivePath)
    .then(() => NodeFSP.rename(pendingArchivePath, archivePath))
    .catch(() => NodeFSP.rm(pendingArchivePath, { force: true }).catch(() => undefined));
  await NodeFSP.truncate(logPath, 0).catch(() => undefined);
}

async function serviceLogPath(
  options: LauncherOptions,
  serviceUnit: ServiceUnit | undefined,
): Promise<string | undefined> {
  if (options.logFile !== undefined) return options.logFile;
  if (serviceUnit === undefined) return undefined;
  const contents = await NodeFSP.readFile(serviceUnit.path)
    .then(decodeServiceUnit)
    .catch(() => undefined);
  return contents === undefined ? undefined : serviceUnitLogPathOf(contents);
}

function serviceLogs(logPath: string, redirect: boolean) {
  let starting: Promise<void> | undefined;
  let rotation: NodeJS.Timeout | undefined;
  let output: NodeFS.WriteStream | undefined;
  const pending: Array<Buffer> = [];
  let pendingBytes = 0;
  return {
    redirect,
    start: () =>
      (starting ??= (async () => {
        await boundServiceLog(logPath);
        if (redirect) {
          output = NodeFS.createWriteStream(logPath, { flags: "a", mode: 0o600 });
          output.on("error", () => undefined);
          for (const chunk of pending) output.write(chunk);
          pending.length = 0;
        }
        rotation = setInterval(() => void boundServiceLog(logPath), SERVICE_LOG_CHECK_INTERVAL_MS);
        rotation.unref();
      })()),
    write: (chunk: Buffer): boolean => {
      if (!redirect) return false;
      if (output !== undefined) {
        if (output.writableLength + chunk.length <= MAX_PENDING_OUTPUT_BYTES) output.write(chunk);
        return true;
      }
      if (pendingBytes + chunk.length <= MAX_PENDING_OUTPUT_BYTES) {
        pending.push(chunk);
        pendingBytes += chunk.length;
      }
      return false;
    },
    close: async () => {
      await starting?.catch(() => undefined);
      clearInterval(rotation);
      if (output === undefined) return;
      const drained = NodeStreamPromises.finished(output, { cleanup: true }).catch(() => undefined);
      output.end();
      await drained;
    },
  };
}

function readRuntimeRecord(stateDir: string): string | undefined {
  try {
    return readSmallServiceFile(NodePath.join(stateDir, "server-runtime.json"), 4096);
  } catch {
    return undefined;
  }
}

// The child publishes this record after admission and HTTP activation, including on older builds.
function watchRuntimeServing(
  stateDir: string,
  child: NodeChildProcess.ChildProcess,
  previous: string | undefined,
  start: () => Promise<void>,
  rotateOnCleanExit: boolean,
): void {
  let stateWatcher: NodeFS.FSWatcher | undefined;
  let parentWatcher: NodeFS.FSWatcher | undefined;
  const close = () => {
    stateWatcher?.close();
    parentWatcher?.close();
  };
  const check = () => {
    const raw = readRuntimeRecord(stateDir);
    if (raw === undefined || raw === previous) return;
    try {
      const record = JSON.parse(raw);
      if (record?.version === 1 && record.pid === child.pid && record.serviceManaged === true) {
        close();
        void start().catch(() => undefined);
      }
    } catch {}
  };
  const watch = (directory: string, listener: NodeFS.WatchListener<string>) => {
    try {
      return NodeFS.watch(directory, { persistent: false }, listener).on("error", close);
    } catch {
      return undefined;
    }
  };
  const watchState = () =>
    watch(stateDir, (_event, file) => {
      if (file === null || file === "server-runtime.json") check();
    });
  stateWatcher = watchState();
  if (stateWatcher === undefined) {
    parentWatcher = watch(NodePath.dirname(stateDir), () => {
      stateWatcher = watchState();
      if (stateWatcher !== undefined) parentWatcher?.close();
      check();
    });
  }
  check();
  child.once("exit", (code) => {
    close();
    if (code === STATE_DIR_OWNED_EXIT_CODE || code === SECRET_STORE_MAINTENANCE_EXIT_CODE) return;
    check();
    // A clean legacy exit can remove its ready record before the launcher sees it.
    if (code === 0 && rotateOnCleanExit) void start().catch(() => undefined);
  });
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await NodeFSP.access(target);
    return true;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false;
    throw cause;
  }
}

const MANAGED_SERVICE_ENV_NAMES = new Set([
  "PATH",
  "T3CODE_HOME",
  "T3_BOOT_SERVICE_UNIT",
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_PREFLIGHT_UPDATE_ID_ENV,
]);

export async function readServiceEnvironment(
  baseDir: string,
  inherited: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  const environment = { ...inherited };
  let contents: string;
  try {
    contents = await NodeFSP.readFile(NodePath.join(baseDir, SERVICE_ENV_FILE), "utf8");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return environment;
    throw cause;
  }
  for (const [name, value] of Object.entries(NodeUtil.parseEnv(contents))) {
    if (
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) &&
      !MANAGED_SERVICE_ENV_NAMES.has(name.toUpperCase())
    ) {
      environment[name] = value;
    }
  }
  return environment;
}

function runCp(args: ReadonlyArray<string>, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  return new Promise((resolve) => {
    let completed = false;
    const child = NodeChildProcess.execFile("cp", args, (error) => {
      completed = error === null;
    });
    abortServiceSubprocess(child, signal);
    child.once("close", () => resolve(completed));
  });
}

async function copyWithAbort(source: string, destination: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { mode } = await NodeFSP.stat(source);
  await NodeStreamPromises.pipeline(
    NodeFS.createReadStream(source),
    NodeFS.createWriteStream(destination, { mode }),
    signal === undefined ? {} : { signal },
  );
}

// macOS fs.copyFile clone flags fall back to full copies.
async function copyDatabaseFile(
  source: string,
  destination: string,
  signal?: AbortSignal,
): Promise<void> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const platform = process.platform;
  // cp -c replaces files and breaks hard links; copy into hard-linked destinations instead.
  const hardLinked =
    platform === "darwin" &&
    ((await NodeFSP.stat(destination).catch(() => undefined))?.nlink ?? 1) > 1;
  const args =
    platform === "darwin" && !hardLinked
      ? ["-c", source, destination]
      : platform === "linux"
        ? ["--reflink=auto", source, destination]
        : undefined;
  if (args !== undefined && (await runCp(args, signal))) return;
  await copyWithAbort(source, destination, signal);
}

const GIB = 1024 ** 3;
// Cloned backups still need headroom for trial writes and migrations to diverge.
const CLONED_BACKUP_MIN_HEADROOM_BYTES = GIB;
const CLONED_BACKUP_HEADROOM_FRACTION = 0.1;
// While the online backup holds its snapshot, the live WAL and its copy can each reach the server's 128 MiB gate.
const ONLINE_BACKUP_WAL_HEADROOM_BYTES = 2 * 128 * 1024 ** 2;

async function statDatabaseFiles(dbPath: string): Promise<ReadonlyArray<NodeFS.Stats>> {
  const stats: Array<NodeFS.Stats> = [];
  for (const suffix of DATABASE_FILE_SUFFIXES) {
    const stat = await NodeFSP.stat(`${dbPath}${suffix}`).catch((cause: unknown) => {
      if (suffix !== "" && (cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw cause;
    });
    if (stat !== undefined) stats.push(stat);
  }
  return stats;
}

// cp -c silently copies across volumes; require one device matching the APFS system volume's filesystem type.
async function backupCanClone(
  dbPath: string,
  backupRoot: string,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const platform = process.platform;
  if (platform === "darwin") {
    const [backupDirectory, backupFs, systemFs] = await Promise.all([
      NodeFSP.stat(backupRoot),
      NodeFSP.statfs(backupRoot),
      NodeFSP.statfs("/"),
    ]);
    if (backupFs.type !== systemFs.type) return false;
    return (await statDatabaseFiles(dbPath)).every(
      (source) => source.dev === backupDirectory.dev && source.nlink === 1,
    );
  }
  if (platform !== "linux") return false;
  const probe = NodePath.join(backupRoot, `.clone-probe-${NodeCrypto.randomUUID()}`);
  try {
    for (const suffix of DATABASE_FILE_SUFFIXES) {
      const source = `${dbPath}${suffix}`;
      if (suffix !== "" && !(await pathExists(source))) continue;
      if (!(await runCp(["--reflink=always", source, `${probe}${suffix}`], signal))) return false;
    }
    return true;
  } finally {
    for (const suffix of DATABASE_FILE_SUFFIXES) {
      await NodeFSP.rm(`${probe}${suffix}`, { force: true }).catch(() => undefined);
    }
  }
}

export interface BackupSpaceProbe {
  readonly readFreeBytes: (directory: string) => Promise<number>;
  readonly canClone: (dbPath: string, backupRoot: string, signal?: AbortSignal) => Promise<boolean>;
}

const filesystemBackupSpaceProbe: BackupSpaceProbe = {
  readFreeBytes: async (directory) => {
    const stats = await NodeFSP.statfs(directory);
    return stats.bavail * stats.bsize;
  },
  canClone: backupCanClone,
};

// A killed launcher skips the backup's cleanup, and retries only clear their own update's copy.
// Update requests are refused while one is pending, so no staging directory is still in use here.
async function removeAbandonedBackupCopies(
  backupRoot: string,
  signal?: AbortSignal,
): Promise<void> {
  for (const entry of await NodeFSP.readdir(backupRoot)) {
    signal?.throwIfAborted();
    if (!entry.endsWith(".staging")) continue;
    await NodeFSP.rm(NodePath.join(backupRoot, entry), { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}

/** Check before stopping the server so full disks refuse updates without an outage. */
export async function databaseBackupBlocker(
  baseDir: string,
  dbPath: string,
  probe: Partial<BackupSpaceProbe> = {},
  signal?: AbortSignal,
): Promise<string | undefined> {
  const { readFreeBytes, canClone } = { ...filesystemBackupSpaceProbe, ...probe };
  const backupRoot = NodePath.join(baseDir, "runtime", "db-backup");
  await NodeFSP.mkdir(backupRoot, { recursive: true, mode: 0o700 });
  signal?.throwIfAborted();
  await removeAbandonedBackupCopies(backupRoot, signal);
  const [files, free] = await Promise.all([statDatabaseFiles(dbPath), readFreeBytes(backupRoot)]);
  const size = files.reduce((total, file) => total + file.size, 0);
  const fullCopyBytes = size * 1.05 + ONLINE_BACKUP_WAL_HEADROOM_BYTES;
  if (free >= fullCopyBytes) return undefined;
  const clonedBytes = Math.max(
    CLONED_BACKUP_MIN_HEADROOM_BYTES,
    size * CLONED_BACKUP_HEADROOM_FRACTION,
  );
  const needed = (await canClone(dbPath, backupRoot, signal)) ? clonedBytes : fullCopyBytes;
  if (free >= needed) return undefined;
  const gb = (bytes: number) => (bytes / GIB).toFixed(1);
  return `Not enough free disk space to back up the database before updating: ${gb(needed)} GB needed, ${gb(free)} GB free. Free up disk space and try again. The server was not stopped.`;
}

// A child-process copy: closing any descriptor this process opens on the database drops the snapshot's POSIX locks.
async function copyWithoutOpening(
  source: string,
  destination: string,
  signal?: AbortSignal,
): Promise<void> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  if (process.platform === "win32") return copyWithAbort(source, destination, signal);
  if (!(await runCp([source, destination], signal))) throw new Error(`cp ${source} failed.`);
}

// Copies the main file while the server runs; an open read transaction stops SQLite resetting the WAL,
// which `finish` copies after the stop and which overrides any page the copy caught mid-checkpoint.
// `-shm` is left out: its backfill count would make SQLite trust those pages. Past the WAL size gate,
// a write-heavy server's new writes wait, uncommitted, until the server stops.
async function startOnlineDatabaseBackup(
  backupDir: string,
  dbPath: string,
  probe: Partial<BackupSpaceProbe> = {},
  signal?: AbortSignal,
): Promise<
  | {
      readonly finish: () => Promise<ReadonlyArray<StagedServiceFile> | undefined>;
      readonly release: () => void;
    }
  | undefined
> {
  const { canClone } = { ...filesystemBackupSpaceProbe, ...probe };
  signal?.throwIfAborted();
  const canCloneDatabase = await canClone(dbPath, NodePath.dirname(backupDir), signal).catch(
    () => true,
  );
  signal?.throwIfAborted();
  if (canCloneDatabase) return undefined;
  const NodeSqlite = await import("node:sqlite").catch(() => undefined);
  if (NodeSqlite === undefined) return undefined;

  const stagingDir = `${backupDir}.staging`;
  const discardStaging = () =>
    NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  const fallBack = async () => {
    await discardStaging();
    if (!signal?.aborted) {
      process.stderr.write(
        "[service-launcher] Copying the database while the server runs failed. Backing it up offline.\n",
      );
    }
  };
  let stagedMain: StagedServiceFile;
  let snapshot: InstanceType<typeof NodeSqlite.DatabaseSync> | undefined;
  const release = () => {
    try {
      snapshot?.close();
    } catch {}
    snapshot = undefined;
  };
  try {
    await discardStaging();
    await NodeFSP.mkdir(stagingDir, { recursive: true, mode: 0o700 });
    snapshot = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    const mode = String(snapshot.prepare("PRAGMA journal_mode").get()?.journal_mode);
    if (mode.toLowerCase() !== "wal") throw new Error("The database is not in WAL mode.");
    snapshot.exec("BEGIN");
    snapshot.prepare("SELECT count(*) FROM sqlite_schema").get();
    const mainCopy = databaseBackupFile(stagingDir);
    await copyWithoutOpening(dbPath, mainCopy, signal);
    await syncFile(mainCopy);
    stagedMain = inspectStagedServiceFile(mainCopy);
  } catch {
    release();
    await fallBack();
    return undefined;
  }
  const finish = async () => {
    try {
      signal?.throwIfAborted();
      const wal = `${dbPath}-wal`;
      if (inspectRegularServiceFile(wal) === undefined) {
        throw new Error("The WAL disappeared while the snapshot was open.");
      }
      const walCopy = databaseBackupFile(stagingDir, "-wal");
      await copyWithoutOpening(wal, walCopy, signal);
      await syncFile(walCopy);
      return [stagedMain, inspectStagedServiceFile(walCopy)];
    } catch {
      await fallBack();
      return undefined;
    } finally {
      release();
    }
  };
  return { finish, release };
}

const databaseRestorePending = (baseDir: string, pending: PendingServiceUpdate) =>
  pathExists(restoreMarkerPath(baseDir, pending.id));

async function discardDatabaseBackup(baseDir: string, updateId: string): Promise<void> {
  const backupDir = databaseBackupDir(baseDir, updateId);
  if (!(await pathExists(backupDir))) return;
  await NodeFSP.rm(backupDir, { recursive: true, force: true });
  await syncDirectory(NodePath.dirname(backupDir));
}

export async function readServiceState(filePath: string): Promise<ServiceState> {
  const contents = await NodeFSP.readFile(filePath, "utf8");
  const state = parseServiceState(contents) ?? adoptLegacyServiceState(contents);
  if (state === undefined) throw new Error("Service state is invalid or unsupported.");
  return state;
}

type PendingServiceUpdateState =
  | {
      readonly kind: "update_pending" | "rollback_pending";
      readonly updateId: string;
      readonly fromVersion: string;
      readonly targetVersion: string;
      readonly acceptUnprovedSnapshot?: true;
    }
  | {
      readonly kind: "unreadable_state";
      readonly statePath: string;
      readonly cause: unknown;
    };

/**
 * Read-only inspection of the launcher's persisted update state for `baseDir`.
 * Returns a record only when `runtime/service-state.json` records a pending update
 * (using its own rollback marker to distinguish rollback from trial) or cannot be read.
 */
export async function readPendingServiceUpdateState(
  baseDir: string,
  expectedUpdateId?: string,
): Promise<PendingServiceUpdateState | undefined> {
  const statePath = NodePath.join(baseDir, "runtime", SERVICE_STATE_FILE);
  let state: ServiceState;
  try {
    state = await readServiceState(statePath);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      return undefined;
    }
    return { kind: "unreadable_state", statePath, cause };
  }

  if (
    state.update?.status !== "pending" ||
    (expectedUpdateId !== undefined && state.update.id !== expectedUpdateId)
  ) {
    return undefined;
  }

  const pending = state.update;
  let restorePending = false;
  try {
    restorePending = await databaseRestorePending(baseDir, pending);
  } catch (cause) {
    return {
      kind: "unreadable_state",
      statePath: restoreMarkerPath(baseDir, pending.id),
      cause,
    };
  }
  return {
    kind: restorePending ? "rollback_pending" : "update_pending",
    updateId: pending.id,
    fromVersion: pending.fromVersion,
    targetVersion: pending.targetVersion,
    ...(readParkMarker(baseDir)?.snapshotUpdateId === pending.id
      ? { acceptUnprovedSnapshot: true }
      : {}),
  };
}

// An older coordinator can write protocol 2 beside a newer runtime. Adopt
// only its install record, in memory: rewriting it outside the selection lock
// could replace state a concurrent install wrote after this read.
function adoptLegacyServiceState(contents: string): ServiceState | undefined {
  const legacy = parseLegacyServiceState(contents);
  return legacy && { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: legacy.activeVersion };
}

export async function writeServiceState(
  filePath: string,
  state: ServiceState,
  beforeRename?: () => void,
): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true, mode: 0o700 });
  await replaceFileDurably(filePath, `${JSON.stringify(state, null, 2)}\n`, beforeRename);
}

/** Both installer and launcher publish the manager's rendered unit under their unit lease. */
export function writeServiceUnit(path: string, contents: string, beforeRename?: () => void) {
  return replaceFileDurably(
    path,
    path.endsWith(".xml") ? encodeServiceTask(contents) : contents,
    beforeRename,
  );
}

async function runtimeExists(baseDir: string, version: string): Promise<boolean> {
  const paths = runtimePaths(baseDir, version);
  try {
    await inspectPinnedServiceExecutable(paths);
    return readSmallServiceFile(paths.sentinelPath, 1024)?.trim() === version;
  } catch {
    return false;
  }
}

export async function resolveLauncherCliRuntime(
  executablePath: string,
): Promise<string | undefined> {
  const directory = NodePath.dirname(await NodeFSP.realpath(executablePath));
  const runtimeDir = NodePath.dirname(directory);
  if (NodePath.basename(directory) !== "launcher" || NodePath.basename(runtimeDir) !== "runtime") {
    return undefined;
  }
  // The launcher belongs to its install even when CLI flags or T3CODE_HOME select another home.
  const baseDir = NodePath.dirname(runtimeDir);
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const recovery = `Run ${quote(runtimePaths(baseDir, "<version>").entryPath)} service install --base-dir ${quote(baseDir)} (replace <version> with a complete installed version).`;
  const statePath = NodePath.join(runtimeDir, SERVICE_STATE_FILE);
  const { activeVersion } = await readServiceState(statePath).catch((cause: unknown) => {
    const missing = cause instanceof Error && "code" in cause && cause.code === "ENOENT";
    const reason = missing
      ? `Service state is missing at ${statePath}.`
      : `Service state at ${statePath} is invalid or unreadable.`;
    throw new Error(`${reason} ${recovery}`);
  });
  if (!(await runtimeExists(baseDir, activeVersion))) {
    throw new Error(`Selected t3@${activeVersion} runtime is missing or incomplete. ${recovery}`);
  }
  return runtimePaths(baseDir, activeVersion).entryPath;
}

function terminalUpdate<S extends TerminalStatus>(input: {
  readonly pending: PendingServiceUpdate;
  readonly status: S;
  readonly reason?: string;
}): Exclude<ServiceUpdateRecord, PendingServiceUpdate> & { readonly status: S } {
  return {
    id: input.pending.id,
    fromVersion: input.pending.fromVersion,
    targetVersion: input.pending.targetVersion,
    status: input.status,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  };
}

function sendMessage(
  child: NodeChildProcess.ChildProcess,
  message: ServiceLauncherParentMessage,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!child.connected || child.send === undefined) {
      reject(new Error("service child IPC is disconnected."));
      return;
    }
    child.send(message, (error) => (error === null ? resolve() : reject(error)));
  });
}

function waitForExit(child: NodeChildProcess.ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", () => resolve()));
}

async function terminateChild(
  child: NodeChildProcess.ChildProcess,
  signal: NodeJS.Signals,
  overIpc: boolean,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (overIpc) {
    await sendMessage(child, { type: "stop" }).catch(() => child.kill(signal));
  } else {
    child.kill(signal);
  }
  const force = setTimeout(() => child.kill("SIGKILL"), TERMINATE_GRACE_MS);
  try {
    await waitForExit(child);
  } finally {
    clearTimeout(force);
  }
}

/** Task Scheduler names are machine-wide, so each Windows account runs its own task. */
export const serviceTaskName = (domain: string, userName: string) => `t3code-${domain}-${userName}`;

export const serviceLauncherLockPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_LAUNCHER_LOCK_FILE);

// An exclusive SQLite transaction, like the server's owner lock: the OS drops it when the holder dies.
async function tryAcquireSqliteLock(
  lockPath: string,
  busyTimeoutMs = 0,
): Promise<{ readonly close: () => void } | undefined> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(lockPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; BEGIN EXCLUSIVE;`);
    return db;
  } catch (cause) {
    db.close();
    if (cause instanceof Error && "errcode" in cause && cause.errcode === 5) return undefined;
    throw cause;
  }
}

export async function serviceLauncherIsRunning(lockPath: string): Promise<boolean> {
  if (inspectRegularServiceFile(lockPath) === undefined) return false;
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(lockPath, { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 0");
    database.prepare("PRAGMA schema_version").get();
    return false;
  } catch (cause) {
    if (cause instanceof Error && "errcode" in cause && cause.errcode === 5) return true;
    throw cause;
  } finally {
    database.close();
  }
}

export const serviceServingLockPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_SERVING_LOCK_FILE);

/** Whether a launcher has, or is about to start, a server for this home. An idle one does not. */
export const serviceLauncherIsServing = (baseDir: string): Promise<boolean> =>
  serviceLauncherIsRunning(serviceServingLockPath(baseDir)).catch(() => false);

/** Resolves once no launcher holds the lock; the caller bounds the wait through `signal`. */
export async function waitForServiceLauncherExit(
  lockPath: string,
  signal: AbortSignal,
): Promise<void> {
  while (await serviceLauncherIsRunning(lockPath)) {
    signal.throwIfAborted();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function hasLiveLegacyRuntimeOwner(stateDir: string): Promise<boolean> {
  let record: unknown;
  try {
    record = JSON.parse(
      await NodeFSP.readFile(NodePath.join(stateDir, "server-runtime.json"), "utf8"),
    );
  } catch {
    return false;
  }
  if (typeof record !== "object" || record === null || "ownerId" in record) return false;
  const pid = "pid" in record ? record.pid : undefined;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EPERM")) return false;
  }
  const recordedAt = Date.parse(
    "startedAt" in record && typeof record.startedAt === "string" ? record.startedAt : "",
  );
  if (!Number.isFinite(recordedAt)) return true;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const platform = process.platform;
  const { command, args, env } = legacyOwnerStartTimeCommand(pid, platform);
  const output = await new Promise<string | undefined>((resolve) =>
    NodeChildProcess.execFile(
      command,
      args,
      { env: { ...process.env, ...env }, timeout: 2_000, maxBuffer: 16_384 },
      (error, stdout) => resolve(error === null ? stdout : undefined),
    ),
  );
  return legacyOwnerStartedBeforeRecord(output, recordedAt, platform);
}

// Mirror acquireServerOwnership: the lock, then a live pre-lock server-runtime.json owner;
// leave other failures for server startup to report.
export async function stateDirOwned(baseDir: string): Promise<boolean> {
  const rawStateDir = NodePath.join(baseDir, "userdata");
  const stateDir = await NodeFSP.realpath(rawStateDir).catch(() => rawStateDir);
  const lock = await tryAcquireSqliteLock(NodePath.join(stateDir, "server-owner.sqlite")).catch(
    () => null,
  );
  if (lock === null) return false;
  if (lock === undefined) return true;
  lock.close();
  return hasLiveLegacyRuntimeOwner(stateDir);
}

type ServiceDatabaseAdmission =
  | {
      readonly ok: true;
      readonly assertHeld: (imageIdentity?: string, restored?: boolean) => void;
      readonly release: () => void;
    }
  | { readonly ok: false; readonly reason: string };

async function admitServiceDatabase(
  baseDir: string,
  target: ServiceDatabaseTarget,
  mode: "shared" | "exclusive",
  purpose: "update" | "terminal-fence" = "update",
  provedSealed = false,
): Promise<ServiceDatabaseAdmission> {
  const statePath = NodePath.join(baseDir, "userdata");
  const databaseDir = NodePath.dirname(target.location.databasePath);
  const directories = [...new Set([target.location.stateDir, databaseDir])].sort();
  const owners: Array<{ readonly close: () => void }> = [];
  let releaseLayout: (() => void) | undefined;
  const release = () => {
    try {
      releaseLayout?.();
    } finally {
      for (const owner of owners.toReversed()) owner.close();
    }
  };
  const refuse = (reason: string): ServiceDatabaseAdmission => {
    release();
    return { ok: false, reason };
  };
  try {
    const blockage = serviceHomePathBlocker(baseDir, statePath);
    if (blockage !== undefined) return refuse(blockage);
    if (
      purpose === "update" &&
      !provedSealed &&
      directories.some((directory) => readServiceLayout(directory) !== "legacy")
    ) {
      return refuse("secret-store-maintenance");
    }
    if (mode === "exclusive") {
      for (const directory of directories) {
        const ownerPath = NodePath.join(directory, "server-owner.sqlite");
        const ownerFile = inspectRegularServiceFile(ownerPath);
        if (ownerFile !== undefined || purpose === "update") {
          const owner = await tryAcquireSqliteLock(ownerPath);
          if (owner === undefined) return refuse("home-owned");
          owners.push(owner);
        }
        if (await hasLiveLegacyRuntimeOwner(directory)) return refuse("home-owned");
      }
    }
    const lease =
      purpose === "terminal-fence" || provedSealed
        ? acquireServiceLayout(statePath, directories, mode, () => undefined)
        : acquireServiceLayout(statePath, directories, mode);
    if (!lease.ok) return refuse(lease.reason);
    releaseLayout = lease.release;
    const assertHeld = (imageIdentity = target.imageIdentity, restored = false) => {
      lease.assertHeld();
      const current = inspectServiceDatabase(baseDir, target.logicalPath);
      const fileIdentity = restored ? current.fileIdentity : target.fileIdentity;
      if (
        (restored && current.database !== "regular") ||
        !sameServiceDatabase({ ...target, imageIdentity, fileIdentity }, current)
      ) {
        throw new Error("The database target changed during admission.");
      }
    };
    assertHeld();
    return { ok: true, assertHeld, release };
  } catch {
    return refuse("database-target-unproved");
  }
}

function sameServiceSelection(selected: ServiceState, expected: ServiceState): boolean {
  if (
    selected.activeVersion !== expected.activeVersion ||
    selected.previousVersion !== expected.previousVersion ||
    selected.update?.id !== expected.update?.id ||
    selected.update?.status !== expected.update?.status
  ) {
    return false;
  }
  return expected.update?.status === "pending"
    ? samePendingServiceUpdate(selected.update, expected.update)
    : true;
}

type RuntimeProof = (
  | { readonly status: "missing" | "blocked" }
  | { readonly status: "ready"; readonly stillInstalled: () => Promise<boolean> }
) & { readonly store?: ServiceLayoutProof };
type CheckedPendingUpdate = {
  readonly facts: PendingUpdateFacts;
  readonly target: ServiceDatabaseTarget;
  readonly snapshot: ReturnType<typeof inspectServiceSnapshot>;
  readonly candidate: RuntimeProof;
  readonly fallback: RuntimeProof;
  readonly assertAdmitted: (imageIdentity?: string, restored?: boolean) => void;
  readonly publishFence: (beforePublish?: () => void) => Promise<void>;
  readonly clearUnselectedFence: () => Promise<void>;
};
type OnlineSnapshot = {
  readonly target: ServiceDatabaseTarget;
  readonly copy: Awaited<ReturnType<typeof startOnlineDatabaseBackup>>;
};
type PendingExecution =
  | Extract<PendingUpdateDecision, { readonly action: "park" }>
  | { readonly action: "handoff"; readonly online: OnlineSnapshot }
  | { readonly action: "fallback"; readonly update: ReturnType<typeof terminalUpdate> }
  | { readonly action: "accepted" | "trial" | "committed" };
type PendingExecutionOptions = {
  readonly phase: PendingUpdateFacts["phase"];
  readonly online?: OnlineSnapshot | undefined;
  readonly expiresAt?: number;
  readonly acceptUnprovedSnapshot?: boolean;
  readonly failure?:
    | { readonly status: "rolled-back" | "failed"; readonly reason: string }
    | undefined;
};

class PendingUpdateBlocked {
  readonly reason: string;

  constructor(reason: string) {
    this.reason = reason;
  }
}

const stopMarkerPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_STOP_MARKER_FILE);
const maintenanceParkPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", ".service-maintenance-parked");

function readParkMarker(baseDir: string) {
  try {
    const marker = readSmallServiceFile(maintenanceParkPath(baseDir), 256)?.trim();
    if (marker === undefined) return undefined;
    const snapshotUpdateId = /^snapshot-unproved ([a-zA-Z0-9_-]{1,128})$/.exec(marker)?.[1];
    if (snapshotUpdateId !== undefined) return { reason: "snapshot-unproved", snapshotUpdateId };
    return { reason: /^[a-z0-9_-]+$/.test(marker) ? marker : "maintenance-parked" };
  } catch {
    return { reason: "maintenance-parked" };
  }
}

export async function readServiceLauncherParkReason(baseDir: string): Promise<string | undefined> {
  if (!(await serviceLauncherIsRunning(serviceLauncherLockPath(baseDir)))) return undefined;
  return readParkMarker(baseDir)?.reason;
}

const restartPendingPath = (baseDir: string) =>
  NodePath.join(baseDir, "runtime", SERVICE_RESTART_PENDING_FILE);

export class Launcher {
  readonly #baseDir: string;
  readonly #statePath: string;
  #state!: ServiceState;
  #child: ManagedChild | null = null;
  #timer: NodeJS.Timeout | undefined;
  #transitions: Promise<void> = Promise.resolve();
  #stopRequested = false;
  readonly #stopSignal = new AbortController();
  #stopping = false;
  #done = false;
  readonly #completion = Promise.withResolvers<void>();
  readonly #backupSpaceProbe: Partial<BackupSpaceProbe> | undefined;
  readonly #serviceUnit: ServiceUnit | undefined;
  readonly #environment: Readonly<NodeJS.ProcessEnv>;
  #childEnvironment: NodeJS.ProcessEnv | undefined;
  readonly #sealedExecutables = new Map<
    string,
    Awaited<ReturnType<typeof inspectPinnedServiceExecutable>>
  >();
  #sealedUpdate: { readonly id: string; readonly keyId: string } | undefined;
  readonly #stateDirOwnerPollMs: number;
  #stateDirFreeProbes = 0;
  readonly #logs: ReturnType<typeof serviceLogs> | undefined;
  readonly #lockPath: string;
  #servingLock: { readonly close: () => void } | undefined;
  readonly #stopChildOverIpc: boolean;

  constructor(
    baseDir: string,
    state: ServiceState | undefined,
    options: {
      readonly backupSpaceProbe?: Partial<BackupSpaceProbe>;
      readonly serviceUnit?: ServiceUnit;
      readonly environment?: Readonly<NodeJS.ProcessEnv>;
      readonly stateDirOwnerPollMs?: number;
      readonly logs?: ReturnType<typeof serviceLogs> | undefined;
      /** Makes this the only launcher for its home; a replacement waits for the one stopping. */
      readonly lockPath?: string;
      /** Windows `kill()` is TerminateProcess, which skips the server's shutdown finalizers. */
      readonly stopChildOverIpc?: boolean;
    } = {},
  ) {
    this.#baseDir = baseDir;
    this.#stateDirOwnerPollMs = options.stateDirOwnerPollMs ?? STATE_DIR_OWNER_POLL_MS;
    this.#backupSpaceProbe = options.backupSpaceProbe;
    this.#serviceUnit = options.serviceUnit;
    this.#environment = { ...(options.environment ?? process.env) };
    this.#logs = options.logs;
    this.#lockPath = options.lockPath ?? serviceLauncherLockPath(baseDir);
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
    this.#stopChildOverIpc = options.stopChildOverIpc ?? process.platform === "win32";
    this.#statePath = NodePath.join(baseDir, "runtime", SERVICE_STATE_FILE);
    if (state !== undefined) this.#state = state;
  }

  async run(): Promise<void> {
    const blocker = serviceHomePathBlocker(this.#baseDir);
    if (blocker !== undefined) throw new Error(serviceLayoutMessage(blocker));
    const onSigterm = () => void this.stop("SIGTERM");
    const onSigint = () => void this.stop("SIGINT");
    process.once("SIGTERM", onSigterm);
    process.once("SIGINT", onSigint);
    try {
      const lock = await this.#acquireLock(this.#lockPath);
      try {
        if (lock !== undefined && !this.#stopRequested) {
          this.#enqueue(async () => {
            // A launcher that just stopped may have moved the selection.
            const state = await readServiceState(this.#statePath).catch(() => undefined);
            if (state === undefined) {
              await this.#parkForMaintenance("selection-unreadable");
              return;
            }
            this.#state = state;
            await this.#clearParkReason();
            await this.#recover();
          });
        }
        await this.#completion.promise;
      } finally {
        if (lock !== undefined) {
          // Releasing the lock says this launcher is done with the home.
          await this.#transitions.catch(() => undefined);
          lock.close();
        }
      }
    } finally {
      this.#releaseServing();
      process.off("SIGTERM", onSigterm);
      process.off("SIGINT", onSigint);
    }
  }

  async #acquireLock(lockPath: string): Promise<{ readonly close: () => void } | undefined> {
    for (let attempt = 1; !this.#stopRequested; attempt++) {
      const lock = await tryAcquireSqliteLock(lockPath);
      if (lock !== undefined) return lock;
      if (attempt >= LOCK_ATTEMPTS) {
        throw new Error("Another T3 Code service launcher still runs for this T3 home.");
      }
      try {
        await NodeTimersPromises.setTimeout(LOCK_RETRY_MS, undefined, {
          signal: this.#stopSignal.signal,
        });
      } catch (cause) {
        if (!this.#stopRequested) throw cause;
      }
    }
    return undefined;
  }

  // Advisory: without it an SSH launch may start its own server, as it does beside no service.
  async #claimServing(): Promise<void> {
    this.#servingLock ??= await tryAcquireSqliteLock(serviceServingLockPath(this.#baseDir)).catch(
      () => undefined,
    );
  }

  #releaseServing(): void {
    this.#servingLock?.close();
    this.#servingLock = undefined;
  }

  #terminate(child: NodeChildProcess.ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
    return terminateChild(child, signal, this.#stopChildOverIpc);
  }

  // Diagnostics are best-effort: a full log filesystem must not stop the launcher waiting for space.
  #log(line: string): void {
    try {
      if (this.#logs?.write(Buffer.from(line)) !== true) process.stderr.write(line);
    } catch {}
  }

  #enqueue(transition: () => Promise<void>): void {
    this.#transitions = this.#transitions
      .then(transition, transition)
      .catch((cause: unknown) =>
        this.#stopRequested
          ? undefined
          : this.#fatal(cause instanceof Error ? cause : new Error(String(cause))),
      );
  }

  async #fatal(error: Error): Promise<void> {
    if (this.#done) return;
    this.#done = true;
    this.#stopping = true;
    this.#clearTimer();
    const child = this.#child?.process;
    this.#child = null;
    if (child !== undefined) await this.#terminate(child);
    this.#completion.reject(error);
  }

  async stop(signal: NodeJS.Signals): Promise<void> {
    // Write synchronously on signal receipt; a terminating child needs the marker in its finalizer.
    try {
      NodeFS.writeFileSync(stopMarkerPath(this.#baseDir), "", { mode: 0o600 });
    } catch {}
    if (this.#stopRequested || this.#stopping) {
      await this.#completion.promise.catch(() => undefined);
      return;
    }
    this.#stopRequested = true;
    this.#stopSignal.abort();
    this.#clearTimer();
    const child = this.#child?.process;
    this.#child = null;
    const termination = child === undefined ? undefined : this.#terminate(child, signal);
    this.#enqueue(async () => {
      this.#stopping = true;
      // An exit-78 transition queued before this one may have started the owner poll.
      this.#clearTimer();
      await termination;
      this.#done = true;
      this.#completion.resolve();
    });
    await this.#completion.promise.catch(() => undefined);
  }

  #clearTimer(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  async #serviceStartDiskSpaceBlocker(): Promise<string | undefined> {
    const databasePath =
      this.#state.update?.status === "pending"
        ? this.#state.update.dbPath
        : NodePath.join(this.#baseDir, "userdata", "statev2.sqlite");
    const freeBytes = async (directory: string): Promise<number | undefined> => {
      try {
        return await filesystemBackupSpaceProbe.readFreeBytes(directory);
      } catch (cause) {
        const parent = NodePath.dirname(directory);
        if ((cause as NodeJS.ErrnoException).code === "ENOENT" && parent !== directory) {
          return freeBytes(parent);
        }
        return undefined;
      }
    };
    const available = await Promise.all([
      freeBytes(this.#baseDir),
      freeBytes(NodePath.dirname(databasePath)),
    ]);
    const proved = available.filter((bytes) => bytes !== undefined);
    if (proved.length === 0) return "Could not check the free disk space for this T3 home.";
    const free = Math.min(...proved);
    return free < MIN_SERVICE_START_FREE_BYTES
      ? `T3 Code needs at least ${MIN_SERVICE_START_FREE_BYTES} bytes free before starting the server; ${free} bytes available.`
      : undefined;
  }

  async #deferForDiskSpace(retry: () => Promise<void>): Promise<boolean> {
    const reason = await this.#serviceStartDiskSpaceBlocker();
    const decision = decidePendingServiceUpdate({
      phase: "start",
      layout: "legacy",
      update: "settled",
      stopped: this.#stopRequested,
      serving: this.#servingLock !== undefined,
      selection: "matches",
      ...(reason === undefined ? {} : { blockage: "waiting-disk-space" }),
    });
    if (decision.action === "stop") return true;
    if (decision.action !== "wait") return false;
    this.#clearTimer();
    this.#releaseServing();
    await this.#recordParkReason("waiting-disk-space");
    if (this.#stopRequested) return true;
    this.#log(
      `[service-launcher] The launcher for ${this.#baseDir} is waiting for disk space (waiting-disk-space).${reason === undefined ? "" : ` ${reason}`} Waiting for free space before retrying.\n`,
    );
    this.#timer = setInterval(
      () =>
        this.#enqueue(async () => {
          if (this.#child !== null || this.#stopping) return;
          if ((await this.#serviceStartDiskSpaceBlocker()) !== undefined) return;
          this.#clearTimer();
          await this.#claimServing();
          await this.#clearParkReason();
          await retry();
        }),
      DISK_SPACE_RETRY_MS,
    );
    return true;
  }

  async #writeSelection(next: ServiceState, assertAdmitted: () => void): Promise<void> {
    const pending = this.#state.update?.status === "pending" ? this.#state.update : undefined;
    const target =
      pending === undefined || next.update?.status === "pending"
        ? undefined
        : inspectServiceDatabase(this.#baseDir, pending.dbPath);
    const launcherBaseDir = target === undefined ? undefined : NodeFS.realpathSync(this.#baseDir);
    await writeServiceState(this.#statePath, next, () => {
      this.#stopSignal.signal.throwIfAborted();
      assertAdmitted();
    });
    this.#state = next;
    if (pending !== undefined && target !== undefined && launcherBaseDir !== undefined) {
      await clearServiceUpdateFence(NodePath.dirname(target.location.databasePath), {
        updateId: pending.id,
        launcherBaseDir,
      });
    }
  }

  async #probeRuntime(
    version: string,
    databasePath: string,
    stateDir: string,
    updateId?: string,
    storeVersion = 1,
    liveDatabasePath?: string,
    signal = this.#stopSignal.signal,
  ): Promise<RuntimeProof> {
    const paths = runtimePaths(this.#baseDir, version);
    const { entryPath } = paths;
    const artifact = {
      command: entryPath,
      args: [],
      entryPath,
      env: { ...this.#environment, [SERVICE_PREFLIGHT_UPDATE_ID_ENV]: updateId },
    };
    try {
      const sentinel = readSmallServiceFile(paths.sentinelPath, 1024);
      if (sentinel === undefined) return { status: "missing" };
      if (sentinel.trim() !== version) return { status: "blocked" };
      const identity = await inspectPinnedServiceExecutable(paths);
      const sealed = storeVersion === 2 ? this.#sealedExecutables.get(version) : undefined;
      let supportsStateDir = true;
      if (sealed?.identity !== identity.identity || sealed.path !== identity.path) {
        const capabilities = readRuntimeCapabilities(
          await runServiceArtifactProbe(
            artifact,
            RUNTIME_CAPABILITIES_ARGS,
            SERVICE_CAPABILITIES_TIMEOUT_MS,
            signal,
          ),
        );
        if (!runtimeCanReadSecretStore(capabilities, storeVersion)) {
          return { status: "blocked" };
        }
        supportsStateDir = capabilities.status === "ready";
        if (supportsStateDir) {
          const guard = await runServiceArtifactProbe(
            artifact,
            LAUNCHER_GUARD_ARGS,
            SERVICE_CAPABILITIES_TIMEOUT_MS,
            signal,
          );
          const witness = readLauncherGuard(guard);
          if (witness?.path !== identity.path || (storeVersion === 2 && witness.version !== 2)) {
            return { status: "blocked" };
          }
          if (storeVersion === 2 && (await serviceExecutableMatches(entryPath, identity)))
            this.#sealedExecutables.set(version, identity);
        }
      }
      const stillInstalled = async () =>
        readSmallServiceFile(paths.sentinelPath, 1024)?.trim() === version &&
        (await serviceExecutableMatches(entryPath, identity));
      if (storeVersion === 2 && liveDatabasePath === undefined) {
        return (await stillInstalled())
          ? { status: "ready", stillInstalled }
          : { status: "blocked" };
      }
      const result = await runServiceArtifactProbe(
        artifact,
        servicePreflightArgs({
          databasePath,
          stateDir,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
          supportsStateDir,
          ...(liveDatabasePath === undefined ? {} : { liveDatabasePath }),
        }),
        SERVICE_PREFLIGHT_TIMEOUT_MS,
        signal,
        updateId !== undefined,
      );
      const preflight = readServicePreflightResult(
        result,
        SERVICE_LAUNCHER_PROTOCOL,
        version,
        liveDatabasePath !== undefined,
      );
      if (preflight === undefined || !(await stillInstalled())) return { status: "blocked" };
      const witness = preflight.store === undefined ? {} : { store: preflight.store };
      return preflight.status === "ready"
        ? { status: "ready", stillInstalled, ...witness }
        : { status: "blocked", ...witness };
    } catch (cause) {
      return { status: (cause as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "blocked" };
    }
  }

  async #clearRestartPending(): Promise<void> {
    const marker = restartPendingPath(this.#baseDir);
    const version = (await NodeFSP.readFile(marker, "utf8").catch(() => undefined))?.trim();
    if (
      !this.#stopRequested &&
      version !== undefined &&
      isExactServiceVersion(version) &&
      compareExactServiceVersions(version, this.#state.activeVersion) <= 0
    ) {
      NodeFS.rmSync(marker, { force: true });
    }
  }

  async #probeSealedUpdate(
    pending: PendingServiceUpdate,
    target: ServiceDatabaseTarget,
    phase: PendingExecutionOptions["phase"],
    signal: AbortSignal,
  ) {
    const snapshot = inspectServiceSnapshot(this.#baseDir, pending, target);
    const stateDir = NodePath.join(this.#baseDir, "userdata");
    const liveDatabase = target.location.databasePath;
    const fallbackDatabase =
      snapshot.status === "matches" ? databaseBackupFile(snapshot.directory) : liveDatabase;
    const probe = (version: string, database: string) =>
      this.#probeRuntime(version, database, stateDir, pending.id, 2, pending.dbPath, signal);
    const [candidate, fallback] = await Promise.all([
      probe(pending.targetVersion, liveDatabase),
      probe(pending.fromVersion, fallbackDatabase),
    ]);
    const unprovedFallback =
      snapshot.status === "unproved" &&
      snapshot.legacy !== undefined &&
      (fallback.status === "blocked" || snapshot.interrupted)
        ? await probe(pending.fromVersion, databaseBackupFile(snapshot.legacy.directory))
        : undefined;
    const layouts = [candidate.store, fallback.store, unprovedFallback?.store];
    const transition = layouts.find(
      (store) =>
        store !== undefined && store.layout !== "unproved" && store.layout !== "stable-sealed",
    );
    const keys = new Set(
      layouts.flatMap((store) => (store?.layout === "stable-sealed" ? [store.keyId] : [])),
    );
    const keyId = keys.size === 1 && transition === undefined ? [...keys][0] : undefined;
    const layout = transition?.layout ?? (keyId === undefined ? "unproved" : "stable-sealed");
    const candidateStatus =
      (phase === "rollback" ||
        phase === "operator-abandon" ||
        snapshot.interrupted ||
        snapshot.status === "unproved") &&
      candidate.store?.layout === "stable-sealed"
        ? "ready"
        : candidate.status;
    return {
      candidate,
      fallback,
      keyId,
      layout,
      candidateStatus,
      unprovedFallback,
    } as const;
  }

  async #withPendingDecision<A>(
    options: PendingExecutionOptions,
    pending: PendingServiceUpdate,
    perform: (decision: PendingUpdateDecision, proof?: CheckedPendingUpdate) => Promise<A>,
    child?: ManagedChild,
    signal = this.#stopSignal.signal,
  ): Promise<A> {
    const { phase, acceptUnprovedSnapshot } = options;
    const stopped = () =>
      this.#stopRequested ||
      (child !== undefined &&
        (this.#child !== child ||
          !child.process.connected ||
          child.process.exitCode !== null ||
          child.process.signalCode !== null));
    const facts: PendingUpdateFacts = {
      phase,
      ...(acceptUnprovedSnapshot === undefined ? {} : { acceptUnprovedSnapshot }),
      stopped: stopped(),
      selectionMatches: false,
      admission: { ok: false, reason: "database-target-unproved" },
      database: "unsafe",
      snapshot: "absent",
      interrupted: false,
      candidate: "blocked",
      fallback: "blocked",
    };
    if (facts.stopped) return perform(decidePendingServiceUpdate(facts));
    let releaseSelection = await acquireServiceSelectionLock(this.#statePath, signal).catch(
      () => undefined,
    );
    if (releaseSelection === undefined) {
      const current = {
        ...facts,
        stopped: stopped(),
        selectionMatches: true,
        admission: { ok: false, reason: "selection-locked" } as const,
      };
      return perform(decidePendingServiceUpdate(current));
    }
    try {
      const selected = await readServiceState(this.#statePath).catch(() => undefined);
      const selectionMatches =
        selected !== undefined && sameServiceSelection(selected, this.#state);
      if (stopped() || !selectionMatches) {
        return await perform(
          decidePendingServiceUpdate({ ...facts, stopped: stopped(), selectionMatches }),
        );
      }
      const stateDir = NodePath.join(this.#baseDir, "userdata");
      const gate = decidePendingServiceUpdate({
        phase: "layout",
        stopped: stopped(),
        serving: phase === "operator-abandon" || this.#servingLock !== undefined,
      });
      if (gate.action === "park") return await perform(gate);
      if (gate.action === "stop") return await perform({ action: "stop" });
      let target: ServiceDatabaseTarget;
      try {
        target = inspectServiceDatabase(this.#baseDir, pending.dbPath);
      } catch {
        return await perform(decidePendingServiceUpdate({ ...facts, selectionMatches }));
      }
      const mode =
        phase === "trial" || phase === "rollback" || phase === "operator-abandon"
          ? "exclusive"
          : "shared";
      const directory = NodePath.dirname(target.location.databasePath);
      const rememberedKey =
        this.#sealedUpdate?.id === pending.id ? this.#sealedUpdate.keyId : undefined;
      const sealed =
        rememberedKey !== undefined ||
        readServiceLayout(stateDir) === "unproved" ||
        readServiceLayout(directory) === "unproved";
      const before =
        sealed && rememberedKey === undefined
          ? await this.#probeSealedUpdate(pending, target, phase, signal)
          : undefined;
      const layoutGate = (observation: NonNullable<typeof before>, expectedKey?: string) =>
        decidePendingServiceUpdate({
          phase: "layout",
          stopped: stopped(),
          layout:
            expectedKey !== undefined && observation.keyId !== expectedKey
              ? "unproved"
              : observation.layout,
          candidate: observation.candidateStatus,
          fallback:
            observation.unprovedFallback?.status === "ready"
              ? "ready"
              : observation.fallback.status,
        });
      if (before !== undefined) {
        const gate = layoutGate(before);
        if (gate.action === "park") return await perform(gate);
        if (gate.action === "stop") return await perform({ action: "stop" });
      }
      const fence = {
        updateId: pending.id,
        launcherBaseDir: NodeFS.realpathSync(this.#baseDir),
      };
      const assertFenceOwner = () => {
        for (const candidate of serviceDatabaseDirectories(stateDir)) {
          const existing = readServiceUpdateFence(candidate);
          if (existing !== undefined && !sameServiceUpdateFence(existing, fence)) {
            throw new PendingUpdateBlocked("service_update_pending");
          }
        }
      };
      if (!sealed && mode === "exclusive" && readServiceUpdateFence(directory) === undefined) {
        const repair = await admitServiceDatabase(this.#baseDir, target, "shared");
        if (!repair.ok) {
          return await perform(
            decidePendingServiceUpdate({ ...facts, selectionMatches, admission: repair }),
          );
        }
        try {
          await publishServiceUpdateFence(directory, fence, () => {
            if (stopped()) throw new PendingUpdateBlocked("database-admission-changed");
            repair.assertHeld();
            assertFenceOwner();
          });
        } finally {
          repair.release();
        }
      }
      const admission = await admitServiceDatabase(this.#baseDir, target, mode, "update", sealed);
      const admitted = {
        ...facts,
        selectionMatches,
        admission,
        database: target.database,
        ...(sealed ? { layout: "stable-sealed" as const } : {}),
      };
      if (!admission.ok) return await perform(decidePendingServiceUpdate(admitted));
      try {
        const proved = sealed
          ? await this.#probeSealedUpdate(pending, target, phase, signal)
          : undefined;
        if (proved !== undefined) {
          const gate = layoutGate(proved, before?.keyId ?? rememberedKey);
          if (gate.action === "park") return await perform(gate);
          if (gate.action === "stop") return await perform({ action: "stop" });
          admission.assertHeld();
          if (proved.keyId !== undefined)
            this.#sealedUpdate = { id: pending.id, keyId: proved.keyId };
        }
        const publishFence = (beforePublish?: () => void) =>
          publishServiceUpdateFence(directory, fence, () => {
            beforePublish?.();
            admission.assertHeld();
            assertFenceOwner();
          });
        const clearUnselectedFence = async () => {
          const installed = await readServiceState(this.#statePath);
          if (sameServiceSelection(installed, this.#state) && installed.update?.id !== pending.id) {
            await clearServiceUpdateFence(directory, fence);
          }
        };
        try {
          assertFenceOwner();
          if (phase !== "accept") await publishFence();
        } catch (cause) {
          if (cause instanceof ServiceUpdateFenceReadError) throw cause;
          return await perform(
            decidePendingServiceUpdate({
              ...admitted,
              admission: { ok: false, reason: "service_update_pending" },
            }),
          );
        }
        if (
          (phase === "trial" || phase === "rollback") &&
          (await this.#serviceStartDiskSpaceBlocker()) !== undefined
        ) {
          return await perform(
            decidePendingServiceUpdate({
              ...admitted,
              stopped: stopped(),
              operationFailure: "waiting-disk-space",
            }),
          );
        }
        const snapshot = inspectServiceSnapshot(this.#baseDir, pending, target);
        const { interrupted } = snapshot;
        const checked = { ...admitted, snapshot: snapshot.status, interrupted };
        let fallback: RuntimeProof = { status: "blocked" };
        let candidate: RuntimeProof = { status: "blocked" };
        let unprovedFallback: RuntimeProof | undefined;
        if (proved !== undefined) {
          ({ candidate, fallback, unprovedFallback } = proved);
        } else if (phase === "accept") {
          fallback = {
            status: "ready",
            stillInstalled: () => runtimeExists(this.#baseDir, pending.fromVersion),
          };
          candidate = {
            status: "ready",
            stillInstalled: () => runtimeExists(this.#baseDir, pending.targetVersion),
          };
        } else if (
          phase !== "commit" &&
          !stopped() &&
          (snapshot.status === "absent" ||
            snapshot.status === "matches" ||
            (snapshot.status === "unproved" && snapshot.legacy !== undefined) ||
            phase === "operator-abandon") &&
          (target.database === "regular" || interrupted)
        ) {
          releaseSelection();
          releaseSelection = undefined;
          const fallbackDatabase =
            snapshot.status === "matches"
              ? databaseBackupFile(snapshot.directory)
              : !interrupted && target.database === "regular"
                ? target.location.databasePath
                : undefined;
          if (fallbackDatabase !== undefined) {
            fallback = await this.#probeRuntime(
              pending.fromVersion,
              fallbackDatabase,
              directory,
              pending.id,
            );
          }
          if (
            snapshot.status === "unproved" &&
            snapshot.legacy !== undefined &&
            (fallback.status === "blocked" || interrupted) &&
            !stopped()
          ) {
            unprovedFallback = await this.#probeRuntime(
              pending.fromVersion,
              databaseBackupFile(snapshot.legacy.directory),
              directory,
              pending.id,
            );
          }
          if (
            fallback.status === "ready" &&
            snapshot.status !== "unproved" &&
            phase !== "rollback" &&
            phase !== "operator-abandon" &&
            !interrupted &&
            !stopped()
          ) {
            candidate = await this.#probeRuntime(
              pending.targetVersion,
              target.location.databasePath,
              directory,
              pending.id,
            );
          }
        }
        const assertAdmitted = (imageIdentity?: string, restored?: boolean) => {
          if (stopped()) throw new Error("The service or update request stopped.");
          admission.assertHeld(imageIdentity, restored);
          assertFenceOwner();
          if (!sameServiceUpdateFence(readServiceUpdateFence(directory), fence)) {
            throw new Error("The pending service update lost its fence.");
          }
        };
        if (fallback.status === "ready" && !(await fallback.stillInstalled().catch(() => false))) {
          fallback = { status: "blocked" };
        }
        if (
          candidate.status === "ready" &&
          !(await candidate.stillInstalled().catch(() => false))
        ) {
          candidate = { status: "blocked" };
        }
        if (releaseSelection === undefined && !stopped()) {
          releaseSelection = await acquireServiceSelectionLock(this.#statePath, signal).catch(
            () => undefined,
          );
          if (releaseSelection === undefined) {
            return await perform(
              decidePendingServiceUpdate({
                ...checked,
                stopped: stopped(),
                admission: { ok: false, reason: "selection-locked" },
              }),
            );
          }
          const current = await readServiceState(this.#statePath).catch(() => undefined);
          if (current === undefined || !sameServiceSelection(current, this.#state)) {
            return await perform(
              decidePendingServiceUpdate({
                ...checked,
                stopped: stopped(),
                selectionMatches: false,
              }),
            );
          }
        }
        let currentAdmission: PendingUpdateFacts["admission"] = admission;
        try {
          admission.assertHeld();
        } catch {
          currentAdmission = { ok: false, reason: "database-admission-changed" };
        }
        const finalFacts = {
          ...checked,
          admission: currentAdmission,
          stopped: stopped(),
          fallback: fallback.status,
          candidate: candidate.status,
          unprovedSnapshotReady:
            unprovedFallback !== undefined &&
            (await this.#recheckRuntime(unprovedFallback)) === "ready",
        } satisfies PendingUpdateFacts;
        const decision = decidePendingServiceUpdate(finalFacts);
        return await perform(decision, {
          facts: finalFacts,
          target,
          snapshot,
          candidate,
          fallback:
            decision.action === "restore" &&
            snapshot.status === "unproved" &&
            unprovedFallback !== undefined
              ? unprovedFallback
              : fallback,
          assertAdmitted,
          publishFence,
          clearUnselectedFence,
        });
      } finally {
        admission.release();
      }
    } finally {
      releaseSelection?.();
    }
  }

  async #recover(): Promise<void> {
    if (this.#stopRequested) return;
    const blocker = serviceHomePathBlocker(this.#baseDir, NodePath.join(this.#baseDir, "userdata"));
    if (blocker !== undefined) {
      await this.#parkForMaintenance(blocker);
      return;
    }
    await NodeFSP.rm(stopMarkerPath(this.#baseDir), { force: true }).catch(() => undefined);
    await this.#claimServing();
    const update = this.#state.update;
    if (update?.status === "pending") {
      await this.#drivePendingUpdate(update, "trial");
      return;
    }
    await this.#startChild(this.#state.activeVersion, update, update !== undefined);
  }

  static async abandonStoppedUpdate(
    baseDir: string,
    options: { readonly acceptUnprovedSnapshot?: boolean } = {},
  ): Promise<"abandoned" | "none"> {
    const stateDir = NodePath.join(baseDir, "userdata");
    const blocker = serviceHomePathBlocker(baseDir, stateDir);
    if (blocker !== undefined) throw new Error(serviceLayoutMessage(blocker));
    const statePath = NodePath.join(baseDir, "runtime", SERVICE_STATE_FILE);
    const acceptUnprovedSnapshot = options.acceptUnprovedSnapshot ?? false;
    const noPending = () => {
      if (acceptUnprovedSnapshot) throw new Error("This T3 home has no pending service update.");
      return "none" as const;
    };
    const findFenceDirectory = () =>
      serviceDatabaseDirectories(stateDir)
        .map((directory) =>
          readServiceUpdateFence(directory) === undefined ? undefined : directory,
        )
        .find((directory) => directory !== undefined);
    // A corrupt fence is actionable even when the launcher is still running.
    findFenceDirectory();
    const explainUnavailableSelection = (cause?: unknown) => {
      const directory = findFenceDirectory();
      if (directory !== undefined) {
        throw new Error(
          `Recover the service selection at ${statePath} before abandoning the update. ${describeServiceUpdateFenceRemoval(serviceUpdateFencePath(directory))}`,
          { cause },
        );
      }
    };
    let selection;
    try {
      selection = inspectRegularServiceFile(statePath);
    } catch (cause) {
      explainUnavailableSelection(cause);
      throw cause;
    }
    if (selection === undefined) {
      explainUnavailableSelection();
      return noPending();
    }

    const lockPath = serviceLauncherLockPath(baseDir);
    inspectRegularServiceFile(lockPath);
    const lifetime = await tryAcquireSqliteLock(lockPath);
    if (lifetime === undefined) {
      throw new Error("The service launcher is still running. Stop it, then retry abandon-update.");
    }
    try {
      if (await serviceLauncherIsRunning(serviceServingLockPath(baseDir))) {
        throw new Error(
          "The service is still serving this home. Stop it, then retry abandon-update.",
        );
      }
      const state = await readServiceState(statePath).catch((cause: unknown) => {
        explainUnavailableSelection(cause);
        throw cause;
      });
      const launcher = new Launcher(baseDir, state);
      const pending = state.update;
      if (pending?.status !== "pending") {
        if (acceptUnprovedSnapshot) return noPending();
        const release = await acquireServiceSelectionLock(statePath);
        try {
          if (!sameServiceSelection(await readServiceState(statePath), state)) {
            throw new Error("The service selection changed. Check service status, then retry.");
          }
          await launcher.#clearFinishedUpdateFences(stateDir, "operator");
        } finally {
          release();
        }
        return "none";
      }
      const outcome = await launcher.#runPendingDecision(pending, {
        phase: "operator-abandon",
        acceptUnprovedSnapshot,
      });
      if (outcome?.action !== "fallback") {
        const reason = outcome?.action === "park" ? outcome.reason : "database-admission-changed";
        if (reason === "secret-store-maintenance") {
          const directory = findFenceDirectory();
          const fencePath =
            directory === undefined
              ? expectedServiceUpdateFencePath(stateDir, pending.dbPath)
              : serviceUpdateFencePath(directory);
          throw new Error(
            `${SERVICE_PENDING_LAYOUT_MESSAGE} ${describeServiceUpdateFenceRemoval(fencePath)}`,
          );
        }
        const recovery =
          outcome?.action === "park" && outcome.acceptUnprovedSnapshot
            ? "The previous runtime can read the snapshot. If you have checked that the snapshot belongs to this database, retry with --accept-unproved-snapshot to finish recovery."
            : reason === "live-database-compatible"
              ? "The previous runtime can read the live database. Run abandon-update without the flag to keep it."
              : reason === "snapshot-not-eligible"
                ? "This requires a regular snapshot without image metadata that the previous runtime can read."
                : reason === "snapshot-unproved"
                  ? "Check the snapshot and the previous runtime before retrying the restore."
                  : reason === "database-image-changed"
                    ? "Check that the snapshot belongs to this database before retrying recovery."
                    : outcome?.action === "park" && outcome.path !== undefined
                      ? `Check the permissions and contents of ${outcome.path}, then retry.`
                      : "Resolve the reported condition, then retry.";
        throw new Error(`The update could not be abandoned (${reason}). ${recovery}`);
      }
      return "abandoned";
    } finally {
      lifetime.close();
    }
  }

  async #runPendingDecision(
    pending: PendingServiceUpdate,
    options: PendingExecutionOptions,
    child?: ManagedChild,
  ): Promise<PendingExecution | undefined> {
    try {
      return await this.#withPendingDecision(
        options,
        pending,
        (decision, proof) => this.#executePendingDecision(pending, options, decision, proof),
        child,
        this.#updateRequestSignal(options.expiresAt),
      );
    } catch (cause) {
      return this.#executePendingDecision(
        pending,
        options,
        decidePendingServiceUpdate({
          phase: options.phase,
          stopped: this.#stopRequested || (child !== undefined && !child.process.connected),
          selectionMatches: true,
          admission: { ok: true },
          database: "unsafe",
          snapshot: "unproved",
          interrupted: false,
          candidate: "blocked",
          fallback: "blocked",
          operationFailure:
            cause instanceof PendingUpdateBlocked || cause instanceof ServiceUpdateFenceReadError
              ? cause.reason
              : "database-admission-changed",
          ...(cause instanceof ServiceUpdateFenceReadError
            ? { operationFailurePath: cause.path }
            : {}),
        }),
      );
    }
  }

  #updateRequestSignal(expiresAt: number | undefined): AbortSignal {
    if (expiresAt === undefined) return this.#stopSignal.signal;
    return AbortSignal.any([
      this.#stopSignal.signal,
      AbortSignal.timeout(Math.max(0, expiresAt - serviceUpdateRequestClock())),
    ]);
  }

  async #prepareBackupDirectory(pending: PendingServiceUpdate, target: ServiceDatabaseTarget) {
    const directory = NodePath.dirname(databaseBackupDir(this.#baseDir, pending.id));
    const signal = this.#stopSignal.signal;
    await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
    if (await isNoCopyOnWrite(target.location.databasePath, signal)) {
      await markNoCopyOnWrite(directory, signal);
    }
    signal.throwIfAborted();
    await removeAbandonedBackupCopies(directory, signal);
  }

  async #executePendingDecision(
    pending: PendingServiceUpdate,
    options: PendingExecutionOptions,
    decision: PendingUpdateDecision,
    proof?: CheckedPendingUpdate,
    restoredImage?: string,
  ): Promise<PendingExecution | undefined> {
    if (decision.action === "stop") return;
    if (decision.action === "park") return decision;
    if (proof === undefined) throw new PendingUpdateBlocked("database-target-unproved");
    const { phase } = options;
    switch (decision.action) {
      case "accept": {
        const assertRequestAlive = () => {
          if (options.expiresAt !== undefined && serviceUpdateRequestClock() >= options.expiresAt) {
            throw new PendingUpdateBlocked(
              "The update request expired. Retry when the service is ready.",
            );
          }
        };
        assertRequestAlive();
        const blocker = await databaseBackupBlocker(
          this.#baseDir,
          proof.target.location.databasePath,
          this.#backupSpaceProbe,
          this.#updateRequestSignal(options.expiresAt),
        ).catch(
          () =>
            "Could not check that the database backup fits before updating. The server was not stopped.",
        );
        assertRequestAlive();
        if (blocker !== undefined) throw new PendingUpdateBlocked(blocker);
        try {
          await proof.publishFence(assertRequestAlive);
          await this.#writeSelection({ ...this.#state, update: pending }, () => {
            proof.assertAdmitted();
            assertRequestAlive();
          });
        } catch (cause) {
          await proof.clearUnselectedFence().catch(() => undefined);
          throw cause;
        }
        return { action: "accepted" };
      }
      case "capture": {
        if (phase === "online") {
          await this.#prepareBackupDirectory(pending, proof.target);
          const copy = await startOnlineDatabaseBackup(
            databaseBackupDir(this.#baseDir, pending.id),
            proof.target.location.databasePath,
            this.#backupSpaceProbe,
            this.#stopSignal.signal,
          ).catch(() => undefined);
          return { action: "handoff", online: { target: proof.target, copy } };
        }
        const online = options.online;
        let imageIdentity: string;
        try {
          const onlineFiles =
            online !== undefined && sameServiceDatabase(online.target, proof.target)
              ? await online.copy?.finish()
              : undefined;
          online?.copy?.release();
          if (onlineFiles === undefined) await this.#prepareBackupDirectory(pending, proof.target);
          imageIdentity = await captureServiceSnapshot({
            baseDir: this.#baseDir,
            pending,
            target: proof.target,
            onlineFiles,
            signal: this.#stopSignal.signal,
            copy: copyDatabaseFile,
            assertAdmitted: proof.assertAdmitted,
          });
        } catch (cause) {
          if (cause instanceof ServiceUpdateFenceReadError) throw cause;
          throw new PendingUpdateBlocked("db-backup-failed");
        }
        const assertAdmitted = () => proof.assertAdmitted(imageIdentity);
        assertAdmitted();
        const target = {
          ...proof.target,
          imageIdentity,
        };
        const snapshot = inspectServiceSnapshot(this.#baseDir, pending, target);
        const sealed = proof.facts.layout === "stable-sealed";
        const verified = sealed
          ? await this.#probeSealedUpdate(pending, target, "post-capture", this.#stopSignal.signal)
          : undefined;
        const layout =
          verified === undefined
            ? {}
            : {
                layout:
                  verified.keyId === this.#sealedUpdate?.keyId
                    ? verified.layout
                    : ("unproved" as const),
              };
        const facts: PendingUpdateFacts = {
          ...proof.facts,
          ...layout,
          phase: "post-capture",
          stopped: this.#stopRequested,
          snapshot: snapshot.status,
          interrupted: snapshot.interrupted,
          candidate: await this.#recheckRuntime(verified?.candidate ?? proof.candidate),
          ...(verified === undefined
            ? {}
            : { fallback: await this.#recheckRuntime(verified.fallback) }),
          ...((await this.#serviceStartDiskSpaceBlocker()) === undefined
            ? {}
            : { operationFailure: "waiting-disk-space" }),
        };
        return this.#executePendingDecision(
          pending,
          { ...options, phase: facts.phase },
          decidePendingServiceUpdate(facts),
          { ...proof, facts, snapshot, assertAdmitted },
        );
      }
      case "resume": {
        if (phase === "online")
          return { action: "handoff", online: { target: proof.target, copy: undefined } };
        await this.#loadChildEnvironment();
        proof.assertAdmitted();
        return { action: "trial" };
      }
      case "abandon": {
        const update = terminalUpdate({ pending, status: "failed", reason: decision.reason });
        await this.#writeSelection({ ...this.#state, update }, proof.assertAdmitted);
        return { action: "park", reason: decision.reason };
      }
      case "restore": {
        const snapshot =
          proof.snapshot.status === "matches"
            ? proof.snapshot
            : proof.snapshot.status === "unproved" && options.acceptUnprovedSnapshot
              ? proof.snapshot.legacy
              : undefined;
        if (snapshot === undefined) throw new PendingUpdateBlocked("snapshot-unproved");
        let imageIdentity: string;
        try {
          imageIdentity = await restoreServiceSnapshot({
            baseDir: this.#baseDir,
            pending,
            target: proof.target,
            snapshot,
            signal: this.#stopSignal.signal,
            copy: copyDatabaseFile,
            assertAdmitted: proof.assertAdmitted,
          });
        } catch (cause) {
          if (cause instanceof ServiceUpdateFenceReadError) throw cause;
          throw new PendingUpdateBlocked("rollback-copy-failed");
        }
        proof.assertAdmitted(imageIdentity, true);
        const sealed = proof.facts.layout === "stable-sealed";
        const priorStore = proof.fallback.store;
        const fallback = sealed
          ? await this.#probeRuntime(
              pending.fromVersion,
              proof.target.location.databasePath,
              NodePath.join(this.#baseDir, "userdata"),
              pending.id,
              2,
              pending.dbPath,
            )
          : proof.fallback;
        const unchanged =
          !sealed ||
          (priorStore?.layout === "stable-sealed" &&
            fallback.store?.layout === "stable-sealed" &&
            fallback.store.keyId === priorStore.keyId);
        const facts: PendingUpdateFacts = {
          ...proof.facts,
          phase: "post-restore",
          stopped: this.#stopRequested,
          database: "regular",
          ...(!unchanged
            ? {
                layout:
                  fallback.store?.layout === "stable-sealed"
                    ? "unproved"
                    : (fallback.store?.layout ?? "unproved"),
              }
            : {}),
          fallback:
            sealed && (await this.#recheckRuntime(proof.fallback)) !== "ready"
              ? "blocked"
              : await this.#recheckRuntime(fallback),
        };
        return this.#executePendingDecision(
          pending,
          {
            phase: facts.phase,
            failure: options.failure ?? { status: "failed", reason: decision.reason },
          },
          decidePendingServiceUpdate(facts),
          { ...proof, fallback },
          imageIdentity,
        );
      }
      case "select-fallback": {
        const update = terminalUpdate({
          pending,
          ...(options.failure ?? { status: "failed", reason: decision.reason }),
        });
        await this.#writeSelection(
          { ...this.#state, activeVersion: pending.fromVersion, update },
          () => proof.assertAdmitted(restoredImage, restoredImage !== undefined),
        );
        if (update.reason !== "update-abandoned") {
          await discardDatabaseBackup(this.#baseDir, pending.id).catch(() => undefined);
        }
        return { action: "fallback", update };
      }
      case "commit": {
        const update = terminalUpdate({ pending, status: "committed" });
        await this.#writeSelection(
          {
            ...this.#state,
            activeVersion: pending.targetVersion,
            previousVersion: pending.fromVersion,
            update,
          },
          proof.assertAdmitted,
        );
        await discardDatabaseBackup(this.#baseDir, pending.id).catch(() => undefined);
        return { action: "committed" };
      }
    }
  }

  async #recheckRuntime(proof: RuntimeProof): Promise<RuntimeProof["status"]> {
    if (proof.status !== "ready") return proof.status;
    return (await proof.stillInstalled().catch(() => false)) ? "ready" : "blocked";
  }

  async #drivePendingUpdate(
    pending: PendingServiceUpdate,
    phase: "trial" | "rollback",
    failure?: PendingExecutionOptions["failure"],
    online?: OnlineSnapshot,
  ): Promise<void> {
    if (this.#stopRequested) return;
    const outcome = await this.#runPendingDecision(pending, { phase, failure, online });
    if (this.#stopRequested || outcome === undefined) return;
    if (outcome.action === "park") {
      if (outcome.reason === "waiting-disk-space") {
        const retry = () => this.#drivePendingUpdate(pending, phase, failure);
        if (!(await this.#deferForDiskSpace(retry))) await retry();
      } else {
        await this.#parkForMaintenance(
          outcome.reason,
          outcome.path,
          outcome.acceptUnprovedSnapshot ? pending.id : undefined,
        );
      }
    } else if (outcome.action === "trial") {
      try {
        await this.#spawnChild(pending.targetVersion, "trial", pending);
      } catch {
        await this.#drivePendingUpdate(pending, "rollback", {
          status: "failed",
          reason: "candidate-start-failed",
        });
      }
    } else if (outcome.action === "fallback") {
      await this.#startChild(pending.fromVersion, outcome.update, true);
    }
  }

  async #loadChildEnvironment(): Promise<void> {
    this.#childEnvironment ??= await readServiceEnvironment(this.#baseDir, this.#environment);
  }

  async #startChild(version: string, update?: ServiceUpdateRecord, repoint = false): Promise<void> {
    const stopped = () => this.#stopRequested || this.#stopping;
    const decide = (
      facts: Partial<
        Pick<ActiveServiceStartFacts, "selection" | "layout" | "runtime" | "fence" | "blockage">
      > = {},
    ) =>
      decidePendingServiceUpdate({
        phase: "start",
        selection: "matches",
        layout: "legacy",
        update: this.#state.update?.status === "pending" ? "pending" : "settled",
        stopped: stopped(),
        serving: this.#servingLock !== undefined,
        ...facts,
      });
    const blocked = (reason: string, path?: string) =>
      decide(
        reason === "service_update_pending" || reason === "update-fence-unreadable"
          ? { fence: { reason, path } }
          : { blockage: reason },
      );
    const decideStart = async (): Promise<ReturnType<typeof decide>> => {
      if (stopped() || this.#servingLock === undefined) return decide();
      let release = await acquireServiceSelectionLock(
        this.#statePath,
        this.#stopSignal.signal,
      ).catch(() => undefined);
      if (release === undefined) return blocked("selection-locked");
      try {
        const selected = await readServiceState(this.#statePath).catch(() => undefined);
        if (selected === undefined) return decide({ selection: "unreadable" });
        if (!sameServiceSelection(selected, this.#state)) return decide({ selection: "changed" });
        const stateDir = NodePath.join(this.#baseDir, "userdata");
        const databasePath = NodePath.join(stateDir, "statev2.sqlite");
        const pathBlocker = serviceHomePathBlocker(this.#baseDir, stateDir);
        if (pathBlocker !== undefined) return blocked(pathBlocker);
        const plan = decide({ layout: readServiceLayout(stateDir) });
        if (plan.action !== "probe") return plan;
        if (plan.storeVersion === 1 || this.#state.update !== undefined) {
          try {
            await this.#clearFinishedUpdateFences(stateDir);
          } catch (cause) {
            if (cause instanceof ServiceUpdateFenceReadError) throw cause;
            return blocked("service_update_pending");
          }
        }
        const lease = acquireLiveServiceLayout(stateDir, databasePath, undefined, "launcher");
        if (!lease.ok) return blocked(lease.reason, "path" in lease ? lease.path : undefined);
        try {
          const layout = lease.version === 1 ? "legacy" : "unproved";
          const probe = decide({ layout });
          if (probe.action !== "probe") return probe;
          const { storeVersion } = probe;
          if (storeVersion === 1 && (await this.#serviceStartDiskSpaceBlocker()) !== undefined) {
            return blocked("waiting-disk-space");
          }
          release();
          release = undefined;
          const proved = await this.#probeRuntime(
            version,
            databasePath,
            storeVersion === 1
              ? physicalServiceDatabaseDirectory(stateDir, databasePath)
              : stateDir,
            undefined,
            storeVersion,
          );
          if (proved.status !== "ready" || stopped())
            return decide({ layout, runtime: proved.status });
          release = await acquireServiceSelectionLock(
            this.#statePath,
            this.#stopSignal.signal,
          ).catch(() => undefined);
          if (release === undefined) return blocked("selection-locked");
          const reselected = await readServiceState(this.#statePath).catch(() => undefined);
          if (reselected === undefined) return decide({ selection: "unreadable" });
          if (!sameServiceSelection(reselected, this.#state))
            return decide({ selection: "changed" });
          await this.#loadChildEnvironment();
          lease.assertHeld();
          if ((await this.#recheckRuntime(proved)) !== "ready")
            return blocked("active-runtime-changed");
          return decide({ layout, runtime: proved.status });
        } finally {
          lease.release();
        }
      } finally {
        release?.();
      }
    };
    const decision = await decideStart().catch((cause: unknown) =>
      cause instanceof ServiceUpdateFenceReadError
        ? blocked(cause.reason, cause.path)
        : blocked("database-admission-changed"),
    );
    switch (decision.action) {
      case "stop":
        return;
      case "park":
        await this.#parkForMaintenance(decision.reason, decision.path);
        return;
      case "pending":
        if (this.#state.update?.status === "pending")
          await this.#drivePendingUpdate(this.#state.update, "trial");
        return;
      case "probe":
        throw new Error("Service startup reached execution without a runtime proof.");
      case "wait": {
        const retry = () => this.#startChild(version, update, repoint);
        if (!(await this.#deferForDiskSpace(retry))) await retry();
        return;
      }
      case "start": {
        const started = await this.#spawnChild(version, "active", update, decision.repoint).catch(
          async () => {
            await this.#parkForMaintenance("active-start-failed");
            return false;
          },
        );
        if (started && repoint) await this.#repointServiceUnit(version);
      }
    }
  }

  async #clearFinishedUpdateFences(
    stateDir: string,
    source: "startup" | "operator" = "startup",
  ): Promise<void> {
    if (this.#state.update?.status === "pending") return;
    const baseDir = NodeFS.realpathSync(this.#baseDir);
    for (const directory of serviceDatabaseDirectories(stateDir)) {
      const fence = readServiceUpdateFence(directory);
      if (fence?.launcherBaseDir !== baseDir) continue;
      const touched =
        readServiceLayout(stateDir) !== "legacy" || readServiceLayout(directory) !== "legacy";
      const fencePath = serviceUpdateFencePath(directory);
      if (touched && fence.updateId !== this.#state.update?.id) {
        throw new Error(
          `The update fence at ${fencePath} does not match the settled service update.`,
        );
      }
      const databasePath = ["statev2.sqlite", "state.sqlite"]
        .map((file) => NodePath.join(stateDir, file))
        .find(
          (path) =>
            NodePath.dirname(inspectServiceDatabase(baseDir, path).location.databasePath) ===
            directory,
        );
      if (databasePath === undefined) throw new Error("The update fence has no database.");
      const target = inspectServiceDatabase(baseDir, databasePath);
      const probe = () =>
        this.#probeRuntime(
          this.#state.activeVersion,
          target.location.databasePath,
          stateDir,
          fence.updateId,
          2,
          databasePath,
        );
      const ready = touched && source === "startup" ? await probe() : undefined;
      if (
        ready !== undefined &&
        (ready.status !== "ready" || ready.store?.layout !== "stable-sealed")
      )
        throw new Error("The current runtime could not prove the live sealed layout.");
      const admission = await admitServiceDatabase(
        baseDir,
        target,
        "exclusive",
        touched ? "terminal-fence" : "update",
      );
      if (!admission.ok) {
        throw new Error(
          touched
            ? `Could not clear the settled update fence at ${fencePath}. Stop T3 Code for this home and verify its layout before retrying.`
            : admission.reason,
        );
      }
      try {
        if (ready?.store?.layout === "stable-sealed") {
          const current = await probe();
          if (
            current.status !== "ready" ||
            current.store?.layout !== "stable-sealed" ||
            current.store.keyId !== ready.store.keyId ||
            (await this.#recheckRuntime(ready)) !== "ready"
          )
            throw new Error("The sealed layout changed while checking the settled fence.");
        }
        admission.assertHeld();
        await clearServiceUpdateFence(directory, fence);
      } finally {
        admission.release();
      }
    }
  }

  async #spawnChild(
    version: string,
    role: ChildRole,
    update?: ServiceUpdateRecord,
    legacy = false,
  ): Promise<boolean> {
    if (this.#stopRequested || this.#stopping) return false;
    const paths = runtimePaths(this.#baseDir, version);
    const context: ServiceLauncherContext = {
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: version,
      updateStatePath: this.#statePath,
      ...(update === undefined ? {} : { update }),
    };
    const spawnArguments = runtimeSpawnArguments(paths);
    const logs = this.#logs;
    const stateDir = NodePath.join(this.#baseDir, "userdata");
    const previousRecord = logs === undefined ? undefined : readRuntimeRecord(stateDir);
    const redirect = logs?.redirect === true;
    const appendStdout = redirect || isRegularFile(1);
    const appendStderr = redirect || isRegularFile(2);
    const child = NodeChildProcess.spawn(spawnArguments.command, spawnArguments.args, {
      env: { ...this.#childEnvironment, [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify(context) },
      stdio: [
        redirect ? "ignore" : "inherit",
        appendStdout ? "pipe" : "inherit",
        appendStderr ? "pipe" : "inherit",
        "ipc",
      ],
    });
    if (logs?.redirect) {
      child.stdout?.on("data", logs.write);
      child.stderr?.on("data", logs.write);
    } else {
      if (child.stdout !== null) appendOutput(child.stdout, 1);
      if (child.stderr !== null) appendOutput(child.stderr, 2);
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      child.once("error", onError);
      child.once("spawn", () => {
        child.removeListener("error", onError);
        child.on("error", (error) => this.#enqueue(() => Promise.reject(error)));
        resolve();
      });
    });
    if (this.#stopRequested || this.#stopping) {
      await this.#terminate(child);
      return false;
    }
    if (logs !== undefined) {
      watchRuntimeServing(stateDir, child, previousRecord, logs.start, legacy && !redirect);
    }

    const managed: ManagedChild = {
      version,
      role,
      process: child,
    };
    this.#child = managed;
    child.on("message", (value) => {
      const message = decodeServiceLauncherChildMessage(value);
      if (message !== undefined) {
        const receivedAt = serviceUpdateRequestClock();
        this.#enqueue(() => this.#handleMessage(managed, message, receivedAt));
      }
    });
    child.once("exit", (code, signal) =>
      this.#enqueue(() => this.#handleExit(managed, code, signal)),
    );
    if (role === "trial") {
      this.#timer = setTimeout(
        () => this.#enqueue(() => this.#handlePreparedTimeout(managed)),
        PREPARED_TIMEOUT_MS,
      );
    }
    await this.#clearRestartPending().catch(() => undefined);
    return true;
  }

  async #handleMessage(
    child: ManagedChild,
    message: ServiceLauncherChildMessage,
    receivedAt: number,
  ): Promise<void> {
    if (this.#child !== child || this.#stopping) return;
    if (message.type === "request-update") {
      await this.#handleUpdateRequest(child, message, receivedAt);
      return;
    }
    if (message.type === "secret-store-maintenance") {
      child.maintenanceReason = message.reason;
      return;
    }
    await this.#handlePrepared(child, message.updateId);
  }

  async #handleUpdateRequest(
    child: ManagedChild,
    message: Extract<ServiceLauncherChildMessage, { readonly type: "request-update" }>,
    receivedAt: number,
  ): Promise<void> {
    const deadline = Math.min(
      message.deadline?.expiresAt ?? Infinity,
      receivedAt + SERVICE_UPDATE_REQUEST_WAIT_MS,
    );
    const expiresAt = deadline - UPDATE_REPLY_WINDOW_MS;
    const correlation =
      message.deadline === undefined ? {} : { requestId: message.deadline.requestId };
    const reject = (reason: string) =>
      sendMessage(child.process, { type: "update-rejected", reason, ...correlation }).catch(
        () => undefined,
      );
    if (serviceUpdateRequestClock() >= expiresAt) {
      await reject("The update request expired. Retry when the service is ready.");
      return;
    }
    if (child.role !== "active") {
      await reject("Only the active server can request an update.");
      return;
    }
    if (child.version !== this.#state.activeVersion) {
      await reject("The requesting server is not the selected active version.");
      return;
    }
    if (this.#state.update?.status === "pending") {
      await reject("Another server update is already pending.");
      return;
    }
    if (!isExactServiceVersion(message.targetVersion)) {
      await reject("The requested target is not an exact version.");
      return;
    }
    if (compareExactServiceVersions(message.targetVersion, child.version) <= 0) {
      await reject("Remote updates must select a newer server version.");
      return;
    }
    if (!NodePath.isAbsolute(message.dbPath)) {
      await reject("The requested database path is not absolute.");
      return;
    }
    if (!(await runtimeExists(this.#baseDir, message.targetVersion))) {
      await reject("The requested target runtime is missing or incomplete.");
      return;
    }
    const pending: PendingServiceUpdate = {
      id: message.deadline?.requestId ?? NodeCrypto.randomUUID(),
      fromVersion: child.version,
      targetVersion: message.targetVersion,
      dbPath: message.dbPath,
      status: "pending",
    };
    if (this.#state.update?.id === pending.id) {
      await reject("This update request was already handled. Check service status.");
      return;
    }
    const outcome = await this.#runPendingDecision(pending, { phase: "accept", expiresAt }, child);
    if (outcome?.action === "park" && child.process.connected) {
      const message =
        outcome.reason === "selection-changed"
          ? "Service selection changed. Restart the service before updating."
          : outcome.reason.includes(" ")
            ? outcome.reason
            : serviceLayoutMessage(outcome.reason, outcome.path);
      await reject(message).catch(() => undefined);
    }
    if (outcome?.action !== "accepted" || this.#stopRequested) return;
    await sendMessage(child.process, {
      type: "update-accepted",
      updateId: pending.id,
      ...correlation,
    }).catch(() => undefined);
    if (this.#stopRequested) return;
    this.#timer = setTimeout(() => this.#enqueue(() => this.#beginTrial(child)), HANDOFF_DELAY_MS);
  }

  async #beginTrial(child: ManagedChild): Promise<void> {
    const pending = this.#state.update;
    if (this.#child !== child || child.role !== "active" || pending?.status !== "pending") return;
    this.#timer = undefined;
    const outcome = await this.#runPendingDecision(pending, { phase: "online" }, child);
    if (outcome?.action === "park") {
      await this.#parkPendingChild(child, outcome);
      return;
    }
    if (outcome?.action !== "handoff") return;
    this.#child = null;
    try {
      await this.#terminate(child.process);
      await this.#drivePendingUpdate(pending, "trial", undefined, outcome.online);
    } finally {
      outcome.online.copy?.release();
    }
  }

  async #parkPendingChild(
    child: ManagedChild,
    decision: Extract<PendingExecution, { readonly action: "park" }>,
  ): Promise<void> {
    this.#child = null;
    await this.#terminate(child.process);
    await this.#parkForMaintenance(decision.reason, decision.path);
  }

  async #handlePrepared(child: ManagedChild, updateId: string): Promise<void> {
    if (child.role !== "trial") return;
    const pending = this.#state.update;
    if (
      pending?.status !== "pending" ||
      pending.id !== updateId ||
      pending.targetVersion !== child.version
    ) {
      if (pending?.status === "pending") {
        await this.#returnToPrevious(pending, "rolled-back", "invalid-prepared", child);
        return;
      }
      throw new Error("Trial child reported prepared for an unexpected update.");
    }
    this.#clearTimer();
    const outcome = await this.#runPendingDecision(pending, { phase: "commit" }, child);
    if (outcome?.action === "park") await this.#parkPendingChild(child, outcome);
    if (outcome?.action !== "committed") return;
    child.role = "active";
    await sendMessage(child.process, { type: "committed", updateId: pending.id }).catch(
      () => undefined,
    );
    await this.#repointServiceUnit(pending.targetVersion);
  }

  // Selection is durable before this best-effort unit reconciliation.
  async #repointServiceUnit(version: string): Promise<void> {
    const unit = this.#serviceUnit;
    if (unit === undefined || this.#stopRequested) return;
    const signal = this.#stopSignal.signal;
    try {
      const contents = decodeServiceUnit(await NodeFSP.readFile(unit.path));
      const installedBaseDir = serviceUnitBaseDirOf(contents);
      if (
        installedBaseDir === undefined ||
        NodePath.resolve(installedBaseDir) !== NodePath.resolve(this.#baseDir)
      )
        return;
      const repointed = repointServiceUnit(contents, version);
      const stateDir = NodePath.join(this.#baseDir, "userdata");
      const dbPath = NodePath.join(stateDir, "statev2.sqlite");
      const inspectDatabase = () =>
        NodeFS.existsSync(stateDir) ? inspectServiceDatabase(this.#baseDir, dbPath) : undefined;
      const database = inspectDatabase();
      const touched = readServiceLayout(stateDir) === "unproved";
      const probe = () =>
        this.#probeRuntime(
          version,
          dbPath,
          touched ? stateDir : physicalServiceDatabaseDirectory(stateDir, dbPath),
          touched ? NodeCrypto.randomUUID() : undefined,
          touched ? 2 : 1,
          touched ? dbPath : undefined,
        );
      let proof: RuntimeProof | undefined;
      if (repointed !== contents || touched) {
        const preflightLease = acquireLiveServiceLayout(stateDir, dbPath, undefined, "launcher");
        if (!preflightLease.ok) return;
        try {
          proof = await probe();
          if (proof.status !== "ready" || (touched && proof.store?.layout !== "stable-sealed"))
            return;
          preflightLease.assertHeld();
        } finally {
          preflightLease.release();
        }
      }
      const releaseSelection = await acquireServiceSelectionLock(this.#statePath, signal);
      try {
        if (!sameServiceSelection(await readServiceState(this.#statePath), this.#state)) return;
        const releaseUnit = await acquireServiceSelectionLock(unit.path, signal);
        try {
          const lease = acquireLiveServiceLayout(
            stateDir,
            dbPath,
            undefined,
            touched ? () => undefined : "legacy",
          );
          if (!lease.ok) return;
          try {
            if (decodeServiceUnit(await NodeFSP.readFile(unit.path)) !== contents) return;
            const current = inspectDatabase();
            if (
              database === undefined
                ? current !== undefined
                : current === undefined || !sameServiceDatabase(database, current)
            )
              return;
            if (touched) {
              const verified = await probe();
              if (
                verified.status !== "ready" ||
                verified.store?.layout !== "stable-sealed" ||
                proof?.store?.layout !== "stable-sealed" ||
                verified.store.keyId !== proof.store.keyId
              )
                return;
              proof = verified;
            }
            if (proof !== undefined && repointed !== contents) {
              if ((await this.#recheckRuntime(proof)) !== "ready") return;
              await writeServiceUnit(unit.path, repointed, () => {
                signal.throwIfAborted();
                lease.assertHeld();
              });
            }
          } finally {
            lease.release();
          }
        } finally {
          releaseUnit();
        }
      } finally {
        releaseSelection();
      }
      if (!this.#stopRequested) await unit.reload();
    } catch {
      if (!this.#stopRequested)
        this.#log(`[service-launcher] Could not point the service unit at t3@${version}.\n`);
    }
  }

  async #handlePreparedTimeout(child: ManagedChild): Promise<void> {
    const pending = this.#state.update;
    if (this.#child !== child || child.role !== "trial" || pending?.status !== "pending") {
      return;
    }
    this.#timer = undefined;
    await this.#returnToPrevious(pending, "rolled-back", "prepared-timeout", child);
  }

  async #handleExit(
    child: ManagedChild,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> {
    if (this.#child !== child || this.#stopping) return;
    this.#child = null;
    if (code === STATE_DIR_OWNED_EXIT_CODE) {
      await this.#idleWhileStateDirOwned();
      return;
    }
    if (code === SECRET_STORE_MAINTENANCE_EXIT_CODE) {
      await this.#parkForMaintenance(child.maintenanceReason ?? "child-exit-79");
      return;
    }
    if (child.role === "trial") {
      this.#clearTimer();
      const pending = this.#state.update;
      if (pending?.status !== "pending") {
        throw new Error("Trial child exited without matching pending state.");
      }
      await this.#returnToPrevious(
        pending,
        "rolled-back",
        `candidate-exited:${String(code ?? signal ?? "unknown")}`,
      );
      return;
    }

    this.#clearTimer();
    const pending = this.#state.update;
    if (pending?.status === "pending") {
      await this.#drivePendingUpdate(pending, "trial");
      return;
    }
    if (await this.#deferForDiskSpace(() => this.#startChild(child.version, this.#state.update)))
      return;
    throw new Error(`Active child exited unexpectedly (${String(code ?? signal ?? "unknown")}).`);
  }

  async #idleWhileStateDirOwned(): Promise<void> {
    this.#clearTimer();
    if (this.#state.update?.status === "pending") {
      await this.#parkForMaintenance("state-dir-owned");
      return;
    }
    this.#releaseServing();
    this.#log(
      "[service-launcher] Another T3 Code server owns this T3 home. This service starts again once it stops.\n",
    );
    this.#stateDirFreeProbes = 0;
    // The interval also keeps Node alive: signal listeners alone do not.
    this.#timer = setInterval(
      () => this.#enqueue(() => this.#reclaimStateDir()),
      this.#stateDirOwnerPollMs,
    );
  }

  async #reclaimStateDir(): Promise<void> {
    if (this.#stopRequested) {
      this.#clearTimer();
      return;
    }
    if (this.#timer === undefined || this.#child !== null) return;
    const owned = await stateDirOwned(this.#baseDir);
    // A stop during the probe clears the timer.
    if (this.#timer === undefined) return;
    // A relaunching desktop app frees the home for a few seconds; leave it that gap.
    this.#stateDirFreeProbes = owned ? 0 : this.#stateDirFreeProbes + 1;
    if (this.#stateDirFreeProbes < 2) return;
    this.#clearTimer();
    await this.#claimServing();
    this.#log("[service-launcher] The T3 home is free again. Starting the server.\n");
    const update = this.#state.update;
    if (update?.status === "pending") await this.#drivePendingUpdate(update, "trial");
    else await this.#startChild(this.#state.activeVersion, update);
  }

  async #recordParkReason(reason: string, snapshotUpdateId?: string): Promise<void> {
    const marker = snapshotUpdateId === undefined ? reason : `${reason} ${snapshotUpdateId}`;
    await replaceFileDurably(maintenanceParkPath(this.#baseDir), `${marker}\n`).catch(
      () => undefined,
    );
  }

  async #clearParkReason(): Promise<void> {
    await NodeFSP.rm(maintenanceParkPath(this.#baseDir), { force: true }).catch(() => undefined);
  }

  async #parkForMaintenance(
    reason: string,
    path?: string,
    snapshotUpdateId?: string,
  ): Promise<void> {
    if (this.#stopRequested) return;
    await this.#recordParkReason(reason, snapshotUpdateId);
    if (this.#stopRequested) return;
    this.#clearTimer();
    this.#releaseServing();
    const detail = path === undefined ? "" : ` Check the permissions and contents of ${path}.`;
    const recovery =
      snapshotUpdateId !== undefined
        ? " Verify the snapshot, stop the launcher, and retry abandon-update with --accept-unproved-snapshot."
        : reason === "snapshot-unproved"
          ? " Check the update snapshot and previous runtime before restarting."
          : reason.startsWith("active-v2-preflight-") ||
              reason === "legacy_cleanup" ||
              reason === "v2_cleanup"
            ? " Use a compatible current runtime. Run t3 secrets-store status with this home's explicit --base-dir to check recovery before attempting a downgrade."
            : "";
    this.#log(
      `[service-launcher] The launcher for ${this.#baseDir} is parked for maintenance (${reason}).${detail}${recovery} Parking without changing the database until the service is stopped or restarted.\n`,
    );
    // The interval keeps Node alive while parked: signal listeners alone do not.
    this.#timer = setInterval(() => undefined, MAINTENANCE_PARK_KEEPALIVE_MS);
  }

  async #returnToPrevious(
    pending: PendingServiceUpdate,
    status: "rolled-back" | "failed",
    reason: string,
    child?: ManagedChild,
  ): Promise<void> {
    if (child !== undefined) {
      this.#child = null;
      await this.#terminate(child.process);
    }
    await this.#drivePendingUpdate(pending, "rollback", { status, reason });
  }
}

/** Task Scheduler cannot set variables or redirect output, so a Windows task passes them as flags. */
export interface LauncherOptions {
  readonly baseDir?: string | undefined;
  readonly logFile?: string | undefined;
  readonly serviceUnit?: string | undefined;
}

export async function main(options: LauncherOptions = {}): Promise<void> {
  const baseDir = options.baseDir ?? process.env.T3CODE_HOME;
  if (baseDir === undefined || baseDir.trim() === "") {
    throw new Error("T3CODE_HOME is required by the T3 Code service launcher.");
  }
  const blocker = serviceHomePathBlocker(baseDir);
  if (blocker !== undefined) throw new Error(serviceLayoutMessage(blocker));
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
  const windows = process.platform === "win32";
  let logs: ReturnType<typeof serviceLogs> | undefined;
  // A failed stderr write (ENOSPC on a redirected log) is emitted asynchronously; without a listener it is fatal.
  const ignoreOutputError = () => undefined;
  process.stderr.on("error", ignoreOutputError);
  try {
    // What the service manager started the launcher with. It locates the unit; service.env
    // changes only what the server gets.
    const managerEnvironment = {
      ...process.env,
      T3CODE_HOME: baseDir,
      ...(options.serviceUnit === undefined ? {} : { [SERVICE_UNIT_ENV]: options.serviceUnit }),
    };
    const serviceUnit = await serviceUnitFromEnvironment(managerEnvironment);
    const logPath = await serviceLogPath(options, serviceUnit);
    if (logPath !== undefined) logs = serviceLogs(logPath, options.logFile !== undefined);
    const launcher = new Launcher(baseDir, undefined, {
      environment: managerEnvironment,
      ...(serviceUnit === undefined ? {} : { serviceUnit }),
      logs,
    });
    // Ending a scheduled task kills its console host without a signal; the console read fails instead.
    const watchConsole = windows && process.stdin.isTTY === true;
    const onConsoleLost = () => void launcher.stop("SIGTERM");
    if (watchConsole) {
      process.stdin.on("error", () => undefined);
      process.stdin.once("close", onConsoleLost);
      process.stdin.resume();
    }
    try {
      await launcher.run();
    } finally {
      if (watchConsole) {
        process.stdin.off("close", onConsoleLost);
        process.stdin.destroy();
      }
    }
  } catch (cause) {
    logs?.write(
      Buffer.from(`[service-launcher] ${cause instanceof Error ? cause.message : String(cause)}\n`),
    );
    // Agents the server left behind keep the console host, and so the task, running; ending it
    // lets the next repeating trigger start the service again.
    if (windows && options.serviceUnit !== undefined) {
      const taskName = serviceTaskName(process.env.USERDOMAIN ?? "", process.env.USERNAME ?? "");
      NodeChildProcess.spawnSync("schtasks", ["/End", "/TN", taskName], {
        stdio: "ignore",
        windowsHide: true,
      });
    }
    throw cause;
  } finally {
    await logs?.close();
    process.stderr.off("error", ignoreOutputError);
  }
}
