// @effect-diagnostics nodeBuiltinImport:off - Copies files with their modes and holds a native SQLite lock.
// `kl42code migrate-from-t3`: copies a T3 home into the kl42 Code home. The source is only read.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  BOOT_SERVICE,
  type BootServiceIdentity,
  CLI_NAME,
  DEFAULT_HOME_DIRNAME,
  HOME_DATABASE_PATHS,
  LEGACY_BOOT_SERVICE,
  LEGACY_CLI_NAME,
  LEGACY_HOME_DIRNAME,
  PRODUCT_NAME,
} from "@t3tools/shared/brand";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { CliError, Command, Flag } from "effect/cli";

import { checkStableLayoutReadOnly } from "../auth/SecretStoreAdmission.ts";
import { bootServiceBaseDirOf, withLinuxUserManagerEnv } from "../cloud/bootService.ts";
import {
  decodeServiceUnit,
  SERVICE_ENV_FILE,
  SERVICE_LAUNCHER_LOCK_FILE,
  SERVICE_SERVING_LOCK_FILE,
  serviceTaskIsDisabled,
} from "../cloud/serviceProtocol.ts";
import { acquireHomeMigrationGuard, homeMigrationGuardIsHeld } from "../homeMigrationGuard.ts";
import { expandHomePath } from "../os-jank.ts";
import { classifyRecordedMigrationHistory } from "../persistence/Migrations.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ownershipLockPath } from "../serverOwnership.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { copyDatabaseFile, serviceLauncherIsRunning, serviceTaskName } from "../serviceLauncher.ts";
import { hostShellWord } from "./hostShellWord.ts";

export class MigrateFromT3Error extends Schema.TaggedError<MigrateFromT3Error>()(
  "MigrateFromT3Error",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }

  override get [CliError.userMessage]() {
    return this.reason;
  }
}

const isMigrateFromT3Error = Schema.is(MigrateFromT3Error);

const USERDATA = "userdata";
/** `userdata` is renamed into place last: its database is what makes a home count as used. */
const COPIED_ENTRIES = ["private-keys", SERVICE_ENV_FILE, "usage-host-id", USERDATA];
const PRIVATE_ENTRIES = [
  "private-keys",
  SERVICE_ENV_FILE,
  `${USERDATA}/secrets`,
  `${USERDATA}/secrets-v2`,
];
const STAGING_PREFIX = ".migrate-from-t3-";
const ASIDE_PREFIX = "replaced-by-migration-";
const CLONE_THRESHOLD_BYTES = 16 * 1024 ** 2;

/** State of the source's server process, and WAL files, which are copied with their database. */
const isCopiedElsewhere = (relative: string) =>
  relative === `${USERDATA}/server-runtime.json` ||
  relative.startsWith(`${USERDATA}/server-owner.sqlite`) ||
  /^userdata\/state(v2)?\.sqlite-(shm|wal)$/.test(relative);

const errorCode = (cause: unknown) =>
  cause instanceof Error && "code" in cause ? cause.code : undefined;
const statOrUndefined = (file: string) => NodeFS.statSync(file, { throwIfNoEntry: false });
const occupies = (file: string) => NodeFS.lstatSync(file, { throwIfNoEntry: false }) !== undefined;

const attempt = <A>(reason: string, run: () => A | Promise<A>) =>
  Effect.tryPromise({
    try: async () => run(),
    catch: (cause) =>
      isMigrateFromT3Error(cause) ? cause : new MigrateFromT3Error({ reason, cause }),
  });

interface EntrySize {
  readonly files: number;
  readonly bytes: number;
}

function measure(target: string): EntrySize {
  const stat = NodeFS.lstatSync(target, { throwIfNoEntry: false });
  if (stat === undefined) return { files: 0, bytes: 0 };
  if (!stat.isDirectory()) return { files: 1, bytes: stat.size };
  return NodeFS.readdirSync(target)
    .map((name) => measure(NodePath.join(target, name)))
    .reduce(
      (total, entry) => ({ files: total.files + entry.files, bytes: total.bytes + entry.bytes }),
      { files: 0, bytes: 0 },
    );
}

const formatBytes = (bytes: number) => {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const unit = bytes === 0 ? 0 : Math.min(Math.floor(Math.log2(bytes) / 10), units.length - 1);
  return `${(bytes / 1024 ** unit).toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
};

/** Why the server or service launcher of `home` may be running, or undefined when it is stopped. */
const runningServer = Effect.fn("cli.migrate_from_t3.running_server")(function* (home: string) {
  const stateDir = NodePath.join(home, USERDATA);
  const lockPath = ownershipLockPath(stateDir);
  const hasLock = occupies(lockPath);
  const locks = [
    [lockPath, "a server"],
    [NodePath.join(home, "runtime", SERVICE_SERVING_LOCK_FILE), "the background service"],
    [NodePath.join(home, "runtime", SERVICE_LAUNCHER_LOCK_FILE), "the background service"],
  ] as const;
  for (const [lock, holder] of locks) {
    const held = yield* attempt(`Could not check whether ${lock} is in use.`, () =>
      occupies(lock) ? serviceLauncherIsRunning(lock) : false,
    );
    if (held) return `${holder} holds ${lock}`;
  }
  const runtimePath = NodePath.join(stateDir, "server-runtime.json");
  if (!occupies(runtimePath)) return undefined;
  const runtime = yield* readPersistedServerRuntimeState(runtimePath);
  if (Option.isNone(runtime)) {
    return hasLock ? undefined : `${runtimePath} is unreadable, so its server cannot be checked`;
  }
  // A crashed server leaves its record, and its PID may belong to another process by now. The free
  // lock proves that for a server that takes the lock; older ones publish no owner.
  return isProcessAlive(runtime.value.pid) && (runtime.value.ownerId === undefined || !hasLock)
    ? `${runtimePath} names a live process (PID ${runtime.value.pid})`
    : undefined;
});

const canonicalize = (target: string): string => {
  const missing: Array<string> = [];
  let current = NodePath.resolve(target);
  while (true) {
    try {
      return NodePath.join(NodeFS.realpathSync.native(current), ...missing);
    } catch (cause) {
      // A dangling link would make the target land somewhere this plan does not show.
      if (errorCode(cause) !== "ENOENT" || occupies(current)) throw cause;
      missing.unshift(NodePath.basename(current));
      current = NodePath.dirname(current);
    }
  }
};

const contains = (parent: string, child: string) => {
  const relative = NodePath.relative(parent, child);
  return (
    relative !== ".." && !relative.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(relative)
  );
};

/** The home and the real place of everything the copy follows out of it. */
const rootsOf = (home: string) => [
  home,
  ...[...COPIED_ENTRIES, ...HOME_DATABASE_PATHS].flatMap((name) => {
    const entry = NodePath.join(home, name);
    if (!occupies(entry)) return [];
    try {
      return [NodeFS.realpathSync.native(entry)];
    } catch {
      return [NodePath.resolve(NodePath.dirname(entry), NodeFS.readlinkSync(entry))];
    }
  }),
];

const overlapOf = (source: string, target: string) => {
  const targetRoots = rootsOf(target);
  for (const from of rootsOf(source)) {
    const to = targetRoots.find((root) => contains(from, root) || contains(root, from));
    if (to !== undefined) return `${from} and ${to} overlap. Choose separate directories.`;
  }
  return undefined;
};

const windowsTaskName = (
  identity: BootServiceIdentity,
  env: Readonly<Record<string, string | undefined>>,
) => serviceTaskName(identity, env.USERDOMAIN ?? "", env.USERNAME ?? "");

interface InstalledService {
  readonly identity: BootServiceIdentity;
  readonly unitPath: string;
  /** Undefined when the unit does not say; it may then serve any home. */
  readonly baseDir: string | undefined;
  /** Undefined when its manager could not tell. */
  readonly running: boolean | undefined;
}

/** Undefined when the unit does not say or its directory cannot be resolved. */
const servedHome = ({ baseDir }: InstalledService) => {
  try {
    return baseDir === undefined ? undefined : canonicalize(baseDir);
  } catch {
    return undefined;
  }
};

/** An unknown home may be any home. */
const serves = (service: InstalledService, home: string) => (servedHome(service) ?? home) === home;

/** Reads the unit and asks its manager for the state; it changes neither. */
const inspectService = Effect.fn("cli.migrate_from_t3.inspect_service")(function* (
  identity: BootServiceIdentity,
) {
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const uid = yield* HostProcess.UserId;
  const runner = withLinuxUserManagerEnv(yield* ProcessRunner.ProcessRunner, {
    platform,
    uid,
    xdgRuntimeDir: env.XDG_RUNTIME_DIR ?? "",
    rootUnderSudo: uid === 0 && (env.SUDO_USER ?? "") !== "",
  });
  const query = (command: string, args: ReadonlyArray<string>) =>
    runner
      .run({ command, args, timeout: Duration.seconds(5) })
      .pipe(Effect.orElseSucceed(() => undefined));
  const installed = Effect.fnUntraced(function* (
    unitPath: string,
    state: (baseDir: string | undefined) => Effect.Effect<boolean | undefined>,
  ) {
    const baseDir = yield* attempt("", () =>
      bootServiceBaseDirOf(decodeServiceUnit(NodeFS.readFileSync(unitPath))),
    ).pipe(Effect.orElseSucceed(() => undefined));
    const running = yield* state(baseDir);
    // A manager can keep running a unit whose file was deleted.
    if (!occupies(unitPath) && running !== true) return undefined;
    return { identity, unitPath, baseDir, running } satisfies InstalledService;
  });

  if (platform === "darwin") {
    return yield* installed(
      NodePath.join(home, "Library", "LaunchAgents", identity.launchdPlist),
      () =>
        query("launchctl", ["print", `gui/${uid}/${identity.launchdLabel}`]).pipe(
          Effect.map((result) => {
            if (result?.code === 0) return true;
            const unloaded =
              result?.code === 113 ||
              /could not find service/i.test(`${result?.stderr}\n${result?.stdout}`);
            return unloaded ? false : undefined;
          }),
        ),
    );
  }
  if (platform === "win32") {
    const taskName = windowsTaskName(identity, env);
    return yield* installed(
      NodePath.join(env.LOCALAPPDATA ?? "", identity.name, identity.windowsTaskFile),
      Effect.fnUntraced(function* (baseDir) {
        const task = yield* query("schtasks", ["/Query", "/TN", taskName, "/XML"]);
        if (task?.code === 0 && serviceTaskIsDisabled(task.stdout)) return false;
        // Task Scheduler's state is localized; the launcher's lock is what says it runs.
        if (baseDir === undefined) return undefined;
        const lock = NodePath.join(baseDir, "runtime", SERVICE_LAUNCHER_LOCK_FILE);
        return yield* attempt("", () =>
          occupies(lock) ? serviceLauncherIsRunning(lock) : undefined,
        ).pipe(Effect.orElseSucceed(() => undefined));
      }),
    );
  }
  if (platform !== "linux") return undefined;
  const shown = yield* query("systemctl", [
    "--user",
    "show",
    "--property=ActiveState,FragmentPath",
    identity.systemdUnit,
  ]);
  const property = (name: string) =>
    shown?.code === 0
      ? new RegExp(`^${name}=(.*)$`, "m").exec(shown.stdout)?.[1]?.trim() || undefined
      : undefined;
  const activeState = property("ActiveState");
  const xdgConfigHome = env.XDG_CONFIG_HOME ?? "";
  const unitDir = NodePath.join(
    NodePath.isAbsolute(xdgConfigHome) ? xdgConfigHome : NodePath.join(home, ".config"),
    "systemd",
    "user",
  );
  return yield* installed(
    property("FragmentPath") ?? NodePath.join(unitDir, identity.systemdUnit),
    () =>
      Effect.succeed(
        activeState === undefined ? undefined : !["inactive", "failed"].includes(activeState),
      ),
  );
});

const inspectServices = Effect.fn("cli.migrate_from_t3.inspect_services")(function* () {
  const services = yield* Effect.forEach([LEGACY_BOOT_SERVICE, BOOT_SERVICE], inspectService);
  return services.filter((service) => service !== undefined);
});

/** Everything that says a server or service may use `home`. It never writes there. */
const usersOf = Effect.fn("cli.migrate_from_t3.users")(function* (
  home: string,
  services: ReadonlyArray<InstalledService>,
) {
  const server = yield* runningServer(home);
  return [
    ...(server === undefined ? [] : [server]),
    ...services
      .filter((service) => service.running !== false && serves(service, home))
      .map(
        ({ identity, running, unitPath }) =>
          `the ${identity.name} service (${unitPath}) ${running ? "is running" : "could not be checked"}`,
      ),
  ];
});

const entriesOf = (home: string) =>
  COPIED_ENTRIES.filter((name) => occupies(NodePath.join(home, name)));

type Fingerprint = ReadonlyMap<string, string>;

/** Identity, size, mode and mtime of everything a migration copies or moves in `home`. */
function fingerprint(home: string): Fingerprint {
  const found = new Map<string, string>();
  const record = (file: string, follow: boolean) => {
    const stat = (follow ? NodeFS.statSync : NodeFS.lstatSync)(file, {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (stat === undefined) {
      if (occupies(file)) found.set(file, `dangling:${NodeFS.readlinkSync(file)}`);
      return;
    }
    const link = stat.isSymbolicLink() ? NodeFS.readlinkSync(file) : "";
    found.set(file, `${stat.dev}:${stat.ino}:${stat.size}:${stat.mode}:${stat.mtimeNs}:${link}`);
    if (!stat.isDirectory()) return;
    for (const name of NodeFS.readdirSync(file)) record(NodePath.join(file, name), false);
  };
  for (const entry of COPIED_ENTRIES) record(NodePath.join(home, entry), true);
  // SQLite keeps the WAL beside the real database, which a link can place outside userdata.
  for (const file of HOME_DATABASE_PATHS.map((name) => NodePath.join(home, name))) {
    if (statOrUndefined(file) === undefined) continue;
    const real = NodeFS.realpathSync(file);
    record(real, false);
    record(`${real}-wal`, false);
  }
  return found;
}

const changedPath = (before: Fingerprint, after: Fingerprint) =>
  [...new Set([...before.keys(), ...after.keys()])].find(
    (file) => before.get(file) !== after.get(file),
  );

function assertUnchanged(home: string, before: Fingerprint) {
  const changed = changedPath(before, fingerprint(home));
  if (changed === undefined) return;
  throw new MigrateFromT3Error({
    reason: `${changed} changed during the migration. Close every app using ${home} and retry.`,
  });
}

/** Why the source's current database cannot be a T3 Code database, without opening it. */
function databaseProblem(file: string): string | undefined {
  const stat = statOrUndefined(file);
  if (stat === undefined) return `${file} is a link whose target is missing.`;
  if (!stat.isFile()) return `${file} is not a regular file.`;
  const wal = statOrUndefined(`${NodeFS.realpathSync(file)}-wal`);
  return stat.size === 0 && (wal?.size ?? 0) === 0
    ? `${file} is empty, so there is nothing to migrate.`
    : undefined;
}

const currentDatabase = (home: string) =>
  HOME_DATABASE_PATHS.map((file) => NodePath.join(home, file)).find(occupies);

/** Throws unless the source still has the database the plan showed as its current one. */
function assertPlannedDatabase({ source, database }: MigrationPlan): string {
  const planned = database?.path;
  if (planned === undefined || currentDatabase(source) !== planned) {
    throw new MigrateFromT3Error({
      reason: `${planned ?? source} is no longer the current database of ${source}. Nothing was changed; retry.`,
    });
  }
  const problem = databaseProblem(planned);
  if (problem !== undefined) {
    throw new MigrateFromT3Error({ reason: `${problem} Nothing was changed.` });
  }
  return NodePath.relative(source, planned);
}

/** What a killed migration left in the target. Its published half may still be set aside. */
const interruptedMigrations = (target: string) =>
  (occupies(target) ? NodeFS.readdirSync(target) : [])
    .filter((name) => name.startsWith(STAGING_PREFIX))
    .map((name) => {
      const startedAt = name.slice(STAGING_PREFIX.length).split("-")[0];
      const aside = NodePath.join(target, `${ASIDE_PREFIX}${startedAt}`);
      return `An earlier migration was interrupted and left ${NodePath.join(target, name)}.${occupies(aside) ? ` Move what is in ${aside} back into ${target} first.` : ""} Check that ${target} has the data you expect, delete the leftover folder, then retry.`;
    });

export interface MigrationPlan {
  readonly source: string;
  readonly target: string;
  readonly database: { readonly path: string; readonly bytes: number } | undefined;
  readonly sections: ReadonlyArray<{
    readonly name: string;
    readonly present: boolean;
    readonly size: EntrySize;
    readonly copied: boolean;
  }>;
  readonly entries: ReadonlyArray<string>;
  /** Copied entries the target already has. */
  readonly occupied: ReadonlyArray<string>;
  readonly targetHasDatabase: boolean;
  readonly services: ReadonlyArray<InstalledService>;
  /** The target when the plan was made; it is replaced only while it still looks like this. */
  readonly targetState: Fingerprint;
  readonly blockers: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

export const planMigration = Effect.fn("cli.migrate_from_t3.plan")(function* (input: {
  readonly from: string;
  readonly to: string;
  readonly replaceTarget: boolean;
}) {
  const source = yield* attempt(`Could not resolve ${input.from}.`, () => canonicalize(input.from));
  const target = yield* attempt(`Could not resolve ${input.to}.`, () => canonicalize(input.to));
  const inSource = (name: string) => NodePath.join(source, name);
  const blockers: Array<string> = [];
  const warnings: Array<string> = [];
  const services = yield* inspectServices();

  const overlap = yield* attempt(`Could not compare ${source} and ${target}.`, () =>
    overlapOf(source, target),
  );
  if (overlap !== undefined) blockers.push(overlap);

  const databasePath = currentDatabase(source);
  const databaseBytes = (file: string) =>
    (statOrUndefined(file)?.size ?? 0) + (statOrUndefined(`${file}-wal`)?.size ?? 0);
  const database =
    databasePath === undefined
      ? undefined
      : { path: databasePath, bytes: databaseBytes(databasePath) };
  if (database === undefined) {
    blockers.push(`${source} has no T3 Code database to migrate.`);
  } else {
    const problem = yield* attempt(`Could not inspect ${database.path}.`, () =>
      databaseProblem(database.path),
    );
    if (problem !== undefined) blockers.push(problem);
  }

  const sourceUsers = yield* usersOf(source, services);
  const canStopService = services.some(
    (service) => service.running !== false && serves(service, source),
  );
  if (sourceUsers.length > 0) {
    blockers.push(
      `The source is in use: ${sourceUsers.join("; ")}. Finish running agent work, then stop it yourself${canStopService ? " (see the steps below)" : ""}. This command never stops a process.`,
    );
  }
  if (database !== undefined) {
    yield* checkStableLayoutReadOnly(source, NodePath.join(source, USERDATA)).pipe(
      Effect.catchTags({
        SecretStoreAdmissionError: (cause) =>
          Effect.sync(() => {
            blockers.push(
              `The source is not settled: ${cause.message} Resolve it with the installed \`${LEGACY_CLI_NAME}\` first.`,
            );
          }),
      }),
    );
  }

  const inTarget = (name: string) => NodePath.join(target, name);
  const occupied = entriesOf(target);
  const targetHasDatabase = HOME_DATABASE_PATHS.some((file) => occupies(inTarget(file)));
  const targetState = yield* attempt(`Could not read ${target}.`, () => fingerprint(target));
  if (overlap === undefined) {
    const targetUsers = yield* usersOf(target, services);
    if (targetUsers.length > 0) {
      blockers.push(`The target is in use: ${targetUsers.join("; ")}. Stop it first.`);
    }
    const guardProblem = yield* attempt(`Could not check ${target}.`, () => {
      try {
        return homeMigrationGuardIsHeld(target)
          ? `Another migration into ${target} is running.`
          : undefined;
      } catch (cause) {
        return `Could not check whether another migration into ${target} is running: ${reasonOf(cause)}`;
      }
    });
    if (guardProblem !== undefined) {
      blockers.push(guardProblem);
    } else {
      blockers.push(
        ...(yield* attempt(`Could not read ${target}.`, () => interruptedMigrations(target))),
      );
    }
    if (occupied.length > 0 && !input.replaceTarget) {
      blockers.push(
        `${target} already has ${targetHasDatabase ? "a database" : occupied.join(", ")}. Pass --replace-target to move its current data aside (nothing is deleted), or choose another --to.`,
      );
    }
  }

  const section = (name: string, copied: boolean) => ({
    name,
    present: occupies(inSource(name)),
    size: measure(inSource(name)),
    copied,
  });
  const settingsPath = inSource(`${USERDATA}/settings.json`);
  const settings = yield* attempt("", () => NodeFS.readFileSync(settingsPath, "utf8")).pipe(
    Effect.orElseSucceed(() => ""),
  );
  if ([source, NodePath.resolve(input.from)].some((home) => settings.includes(home))) {
    warnings.push(
      `settings.json names paths under ${source}. They are copied unchanged and keep pointing there.`,
    );
  }
  if (occupies(inSource("worktrees")) || occupies(inSource("scratch"))) {
    warnings.push(
      `Threads keep using their existing worktrees and folders under ${source}. Keep that directory, also after the switch.`,
    );
  }
  warnings.push(
    "The copy keeps this machine's environment identity, so never run both homes at the same time.",
  );

  return {
    source,
    target,
    database,
    sections: [
      section(`${USERDATA}/settings.json`, true),
      section(`${USERDATA}/secrets`, true),
      ...(occupies(inSource(`${USERDATA}/secrets-v2`))
        ? [section(`${USERDATA}/secrets-v2`, true), section("private-keys", true)]
        : []),
      section(`${USERDATA}/attachments`, true),
      section(SERVICE_ENV_FILE, true),
      section("runtime", false),
    ],
    entries: entriesOf(source),
    occupied,
    targetHasDatabase,
    services,
    targetState,
    blockers,
    warnings,
  } satisfies MigrationPlan;
});

/**
 * Holds a shared lock on the source's ownership file, so no server can take it during the copy.
 * Read-only: it creates nothing, and a home without that file has no lock to hold.
 */
const holdSourceStopped = (source: string) =>
  Effect.acquireRelease(
    attempt(`A server started in ${source}. Nothing was changed; stop it and retry.`, () => {
      const lockPath = ownershipLockPath(NodePath.join(source, USERDATA));
      if (!occupies(lockPath)) return undefined;
      const db = new NodeSqlite.DatabaseSync(lockPath, { readOnly: true });
      try {
        db.exec("PRAGMA busy_timeout = 0; BEGIN;");
        db.prepare("SELECT count(*) FROM sqlite_schema").get();
        return db;
      } catch (cause) {
        db.close();
        throw cause;
      }
    }),
    (db) => Effect.sync(() => db?.close()),
  );

interface CopyContext {
  readonly source: string;
  readonly staging: string;
  readonly target: string;
  readonly skipped: Array<string>;
}

const isPrivate = (relative: string) =>
  PRIVATE_ENTRIES.some((entry) => relative === entry || relative.startsWith(`${entry}/`));

function copiedLink(context: CopyContext, from: string): string {
  const link = NodeFS.readlinkSync(from);
  const resolved = NodePath.resolve(NodePath.dirname(from), link);
  const inside = COPIED_ENTRIES.some((entry) =>
    contains(NodePath.join(context.source, entry), resolved),
  );
  return inside
    ? NodePath.join(context.target, NodePath.relative(context.source, resolved))
    : resolved;
}

async function copyEntry(context: CopyContext, relative: string): Promise<void> {
  if (isCopiedElsewhere(relative)) return;
  const from = NodePath.join(context.source, relative);
  const to = NodePath.join(context.staging, relative);
  // A home may link its top-level entries or its database elsewhere; the copy stands alone.
  const followed =
    COPIED_ENTRIES.includes(relative) || HOME_DATABASE_PATHS.some((file) => file === relative);
  const stat = await (followed ? NodeFSP.stat(from) : NodeFSP.lstat(from));
  if (stat.isSymbolicLink()) {
    await NodeFSP.symlink(copiedLink(context, from), to);
    return;
  }
  const mode = stat.mode & (isPrivate(relative) ? 0o700 : 0o777);
  if (stat.isDirectory()) {
    await NodeFSP.mkdir(to, { mode: 0o700 });
    for (const name of await NodeFSP.readdir(from)) await copyEntry(context, `${relative}/${name}`);
    await NodeFSP.chmod(to, isPrivate(relative) ? 0o700 : mode);
    return;
  }
  if (!stat.isFile()) {
    context.skipped.push(relative);
    return;
  }
  const real = followed ? await NodeFSP.realpath(from) : from;
  if (stat.size < CLONE_THRESHOLD_BYTES) await NodeFSP.copyFile(real, to);
  else await copyDatabaseFile(real, to);
  await NodeFSP.chmod(to, isPrivate(relative) ? 0o600 : mode);
  if (HOME_DATABASE_PATHS.some((file) => file === relative)) {
    // SQLite keeps the WAL beside the real database, which a link can place outside userdata.
    const wal = `${real}-wal`;
    if (statOrUndefined(wal) !== undefined) await copyDatabaseFile(wal, `${to}-wal`);
  }
}

/** Only the staged copy is opened: opening the source would create or rewrite its WAL files. */
function settleStagedDatabase(file: string, current: boolean) {
  const name = NodePath.relative(NodePath.dirname(NodePath.dirname(file)), file);
  const db = new NodeSqlite.DatabaseSync(file);
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const result = db.prepare("PRAGMA quick_check(1)").get();
    if (result?.quick_check !== "ok") {
      throw new MigrateFromT3Error({
        reason: `The copied ${name} failed its integrity check: ${String(result?.quick_check)}. Nothing was changed.`,
      });
    }
    if (!current) return;
    const ledger = db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'effect_sql_migrations'",
      )
      .get();
    const recorded =
      ledger === undefined
        ? []
        : db
            .prepare("SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id")
            .all()
            .map((row) => ({ id: Number(row.migration_id), name: String(row.name) }));
    if (recorded.length === 0) {
      throw new MigrateFromT3Error({
        reason: `${name} in the source is not a T3 Code database. Nothing was changed.`,
      });
    }
    const history = classifyRecordedMigrationHistory(recorded);
    if (history.status === "incompatible") {
      throw new MigrateFromT3Error({
        reason: `${PRODUCT_NAME} cannot use ${name}: ${history.message} Nothing was changed.`,
      });
    }
  } finally {
    db.close();
  }
}

const isPermissionError = (cause: unknown) => {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return code === "EACCES" || code === "EPERM";
};

const errorCodeOf = (cause: unknown) => (cause as NodeJS.ErrnoException | undefined)?.code;

const metadataOf = (stat: NodeFS.BigIntStats) =>
  [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(
    ":",
  );

const hashDirectoryMetadata = (root: string, hash: NodeCrypto.Hash, prefix = "") => {
  let names: string[];
  try {
    names = NodeFS.readdirSync(root).sort();
  } catch (cause) {
    if (isPermissionError(cause)) {
      hash.update(JSON.stringify([prefix, "unreadable"]));
      return;
    }
    throw cause;
  }
  for (const name of names) {
    const childPath = NodePath.join(root, name);
    const relPath = prefix === "" ? name : `${prefix}/${name}`;
    let child: NodeFS.BigIntStats;
    try {
      child = NodeFS.lstatSync(childPath, { bigint: true });
    } catch (cause) {
      if (isPermissionError(cause)) {
        hash.update(JSON.stringify([relPath, "unreadable"]));
        continue;
      }
      throw cause;
    }
    hash.update(JSON.stringify([relPath, metadataOf(child)]));
    if (child.isDirectory()) {
      hashDirectoryMetadata(childPath, hash, relPath);
    }
  }
};

const identityOf = (file: string, before?: NodeFS.BigIntStats) => {
  const stat = NodeFS.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat || (before && (before.dev !== stat.dev || before.ino !== stat.ino))) return undefined;
  const metadata = metadataOf(stat);
  if (stat.isSymbolicLink()) {
    try {
      return `${metadata}:${NodeFS.readlinkSync(file)}`;
    } catch (cause) {
      if (isPermissionError(cause)) return `${metadata}:unreadable`;
      throw cause;
    }
  }
  const hash = NodeCrypto.createHash("sha256");
  if (stat.isFile()) {
    const flags =
      NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0);
    let fd: number | undefined;
    try {
      fd = NodeFS.openSync(file, flags);
      const opened = NodeFS.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) return undefined;
      const buffer = Buffer.allocUnsafe(64 * 1024);
      for (;;) {
        const count = NodeFS.readSync(fd, buffer);
        if (count === 0) break;
        hash.update(buffer.subarray(0, count));
      }
    } catch (cause) {
      if (isPermissionError(cause)) return `${metadata}:unreadable`;
      const code = errorCodeOf(cause);
      if (code === "ELOOP" || code === "ENXIO") return undefined;
      throw cause;
    } finally {
      if (fd !== undefined) NodeFS.closeSync(fd);
    }
  } else if (stat.isDirectory()) {
    hashDirectoryMetadata(file, hash);
  }
  return `${metadata}:${hash.digest("hex")}`;
};

const reasonOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/**
 * Swaps the staged copy in and restores the previous entries when a move or `verify` fails.
 * Synchronous, so nothing in this process runs between a check and its rename. The guard and the
 * ownership locks keep servers and other migrations out; a foreign program writing the same entry
 * between the two is not excluded, because Node has no rename that refuses to replace.
 */
export function publishMigration(input: {
  readonly staging: string;
  readonly target: string;
  readonly aside: string;
  readonly entries: ReadonlyArray<string>;
  readonly occupied: ReadonlyArray<string>;
  /** Runs once everything is in place; throwing rolls it back. */
  readonly verify: () => void;
}) {
  const done: Array<{ from: string; to: string; identity: string | undefined }> = [];
  const move = (from: string, to: string) => {
    if (occupies(to)) {
      throw new MigrateFromT3Error({ reason: `${to} appeared during the migration.` });
    }
    const pre = NodeFS.lstatSync(from, { bigint: true, throwIfNoEntry: false });
    NodeFS.renameSync(from, to);
    // Rename changes ctime. Keep the move on the rollback list even if fingerprinting fails.
    const entry: (typeof done)[number] = { from, to, identity: undefined };
    done.push(entry);
    if (pre) entry.identity = identityOf(to, pre);
  };
  const restore = ({ from, to, identity }: (typeof done)[number]) => {
    const previous =
      from.startsWith(`${input.target}${NodePath.sep}`) && !from.startsWith(input.staging);
    const problem = (why: string) =>
      previous
        ? `The previous ${NodePath.basename(from)} is still at ${to}: ${why}.`
        : `The copied ${NodePath.basename(from)} is still at ${to}: ${why}.`;
    try {
      const current = identityOf(to);
      if (current === undefined) return problem("it is gone from there");
      if (identity === undefined) return problem("it could not be verified");
      if (current !== identity) return problem("something else replaced it");
      if (occupies(from)) return problem(`${from} is taken by a newer file`);
      NodeFS.renameSync(to, from);
      return undefined;
    } catch (cause) {
      return problem(reasonOf(cause));
    }
  };
  try {
    if (input.occupied.length > 0) NodeFS.mkdirSync(input.aside, { mode: 0o700 });
    // The database goes aside first and arrives last, so no half-migrated home looks complete.
    for (const name of input.occupied.toReversed()) {
      move(NodePath.join(input.target, name), NodePath.join(input.aside, name));
    }
    for (const name of input.entries) {
      move(NodePath.join(input.staging, name), NodePath.join(input.target, name));
    }
    input.verify();
  } catch (cause) {
    const unrecovered = done.toReversed().flatMap((entry) => restore(entry) ?? []);
    try {
      if (occupies(input.aside)) NodeFS.rmdirSync(input.aside);
    } catch {
      // It still holds an entry named above.
    }
    throw new MigrateFromT3Error({
      reason: `Could not publish the copy into ${input.target}: ${reasonOf(cause)} ${
        unrecovered.length === 0
          ? "Its previous state was restored. Nothing was changed."
          : `These entries could not be put back:\n${unrecovered.map((line) => `  - ${line}`).join("\n")}`
      }`,
      cause,
    });
  }
}

export const applyMigration = Effect.fn("cli.migrate_from_t3.apply")(function* (
  plan: MigrationPlan,
) {
  if (plan.blockers.length > 0) {
    return yield* new MigrateFromT3Error({ reason: plan.blockers.join("\n") });
  }
  const { source, target } = plan;
  const startedAt = yield* Clock.currentTimeMillis;
  const aside = NodePath.join(target, `${ASIDE_PREFIX}${startedAt}`);
  const assertSeparate = attempt(`Could not compare ${source} and ${target}.`, () => {
    const overlap = overlapOf(canonicalize(source), canonicalize(target));
    if (overlap !== undefined) {
      throw new MigrateFromT3Error({ reason: `${overlap} Nothing was changed.` });
    }
    const moved = [source, target].find((home) => canonicalize(home) !== home);
    if (moved !== undefined) {
      throw new MigrateFromT3Error({
        reason: `${moved} now leads somewhere else. Nothing was changed; retry.`,
      });
    }
  });
  const assertUnused = Effect.gen(function* () {
    const services = yield* inspectServices();
    for (const [name, home] of [
      ["source", source],
      ["target", target],
    ] as const) {
      const users = yield* usersOf(home, services);
      if (users.length > 0) {
        return yield* new MigrateFromT3Error({
          reason: `The ${name} is in use: ${users.join("; ")}. Nothing was changed.`,
        });
      }
    }
  });
  const plannedDatabase = attempt(`Could not inspect ${source}. Nothing was changed.`, () =>
    assertPlannedDatabase(plan),
  );
  const assertStill = (home: string, before: Fingerprint) =>
    attempt(`Could not check ${home}. Nothing was changed.`, () => {
      try {
        assertUnchanged(home, before);
      } catch (cause) {
        throw new MigrateFromT3Error({ reason: `${reasonOf(cause)} Nothing was changed.`, cause });
      }
    });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      yield* holdSourceStopped(source);
      yield* assertSeparate;
      yield* plannedDatabase;
      yield* Effect.acquireRelease(
        attempt(`Could not lock ${target}.`, () => {
          let release: (() => void) | undefined;
          try {
            release = acquireHomeMigrationGuard(target);
          } catch (cause) {
            throw new MigrateFromT3Error({
              reason: `Could not lock ${target}: ${reasonOf(cause)} Nothing was changed.`,
              cause,
            });
          }
          if (release !== undefined) return release;
          throw new MigrateFromT3Error({
            reason: `Another migration into ${target} is running. Nothing was changed.`,
          });
        }),
        (release) => Effect.sync(release),
      );
      // The plan's checks ran before the source lock and the guard were held.
      yield* assertSeparate;
      yield* assertUnused;
      yield* assertStill(target, plan.targetState);
      yield* attempt(`Could not read ${target}. Nothing was changed.`, () => {
        const leftovers = interruptedMigrations(target);
        if (leftovers.length === 0) return;
        throw new MigrateFromT3Error({ reason: `${leftovers.join("\n")} Nothing was changed.` });
      });
      const database = yield* plannedDatabase;
      const sourceState = yield* attempt(`Could not read ${source}. Nothing was changed.`, () => {
        if (entriesOf(source).join() !== plan.entries.join()) {
          throw new MigrateFromT3Error({
            reason: `The contents of ${source} changed. Nothing was changed in ${target}; retry.`,
          });
        }
        return fingerprint(source);
      });
      const staging = yield* Effect.acquireRelease(
        attempt(`Could not write to ${target}.`, () =>
          NodeFSP.mkdtemp(NodePath.join(target, `${STAGING_PREFIX}${startedAt}-`)),
        ),
        (directory) =>
          Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
      );
      const skipped: Array<string> = [];
      yield* attempt(`Could not copy ${source}. The source and target are unchanged.`, async () => {
        for (const entry of plan.entries) {
          await copyEntry({ source, staging, target, skipped }, entry);
        }
        const planned = NodePath.join(staging, database);
        // Opening a missing file would create an empty database.
        if (!NodeFS.lstatSync(planned, { throwIfNoEntry: false })?.isFile()) {
          throw new MigrateFromT3Error({
            reason: `${plan.database?.path} was not copied. Nothing was changed; retry.`,
          });
        }
        settleStagedDatabase(planned, true);
        for (const file of HOME_DATABASE_PATHS.map((name) => NodePath.join(staging, name))) {
          if (file !== planned && occupies(file)) settleStagedDatabase(file, false);
        }
        // An interrupted copy must finish before its staging folder can be removed.
      }).pipe(Effect.uninterruptible);
      yield* checkStableLayoutReadOnly(staging, NodePath.join(staging, USERDATA)).pipe(
        Effect.mapError(
          (cause) =>
            new MigrateFromT3Error({
              reason: `The copied secret store cannot be used: ${cause.message} Nothing was changed.`,
              cause,
            }),
        ),
      );
      yield* assertUnused;
      yield* assertSeparate;
      yield* assertStill(source, sourceState);
      yield* assertStill(target, plan.targetState);
      yield* attempt(`Could not move the copy into ${target}.`, () =>
        publishMigration({
          staging,
          target,
          aside,
          entries: plan.entries,
          occupied: plan.occupied,
          verify: () => assertUnchanged(source, sourceState),
        }),
      ).pipe(Effect.uninterruptible);
      return { skipped, aside: plan.occupied.length > 0 ? aside : undefined };
    }),
  );
});

interface Instructions {
  readonly platform: NodeJS.Platform;
  readonly plan: MigrationPlan;
  /** Names the Windows task, which includes the user. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const homeOption = ({ platform }: Instructions, home: string) =>
  `--base-dir ${hostShellWord(platform, home)}`;

const stopCommands = (input: Instructions, identity: BootServiceIdentity) => {
  if (input.platform === "darwin") {
    return [`launchctl bootout gui/$(id -u)/${identity.launchdLabel}`];
  }
  if (input.platform === "win32") {
    // Ending an enabled task lets Task Scheduler start it again.
    const task = `/TN "${windowsTaskName(identity, input.env ?? {})}"`;
    return [`schtasks /Change ${task} /DISABLE`, `schtasks /End ${task}`];
  }
  return [`systemctl --user stop ${identity.systemdUnit}`];
};

/** Only for a service that is what blocks the migration. */
const stopServiceSteps = (input: Instructions) =>
  input.plan.services
    .filter(
      (service) =>
        service.running !== false &&
        [input.plan.source, input.plan.target].some((home) => serves(service, home)),
    )
    .flatMap(({ identity, unitPath }) => [
      `Stop the ${identity.name} service in ${unitPath} (this interrupts running agent work):`,
      ...stopCommands(input, identity).map((command) => `  ${command}`),
    ]);

export function formatPlan(input: Instructions): string {
  const { plan } = input;
  const { services, database } = plan;
  return [
    `${PRODUCT_NAME} migration`,
    `  From: ${plan.source} (only read)`,
    `  To:   ${plan.target}`,
    "",
    "Source:",
    database === undefined
      ? "  database: missing"
      : `  database: ${database.path} · ${formatBytes(database.bytes)}`,
    ...plan.sections.map(
      ({ name, present, size, copied }) =>
        `  ${name}: ${present ? `${size.files} files · ${formatBytes(size.bytes)}` : "missing"}${copied ? "" : " · not copied, reinstalled as needed"}`,
    ),
    ...(services.length === 0
      ? ["  service: not installed"]
      : services.map(
          ({ unitPath, running, baseDir }) =>
            `  service: ${unitPath}, ${running === undefined ? "state unknown" : running ? "running" : "not running"}, serves ${baseDir ?? "an unknown directory"}`,
        )),
    "",
    "What --apply does:",
    ...(plan.occupied.length > 0
      ? [
          `  1. Moves ${plan.occupied.join(", ")} in ${plan.target} to a replaced-by-migration-* folder there.`,
        ]
      : []),
    `  ${plan.occupied.length > 0 ? 2 : 1}. Copies ${plan.entries.join(", ")} to a staging folder in the target; secrets become 0700/0600.`,
    `  ${plan.occupied.length > 0 ? 3 : 2}. Checks the copied database, then renames the copy into place.`,
    `  It never writes to ${plan.source} and never stops a process.`,
    "",
    ...plan.warnings.map((warning) => `Note: ${warning}`),
    ...(plan.blockers.length > 0
      ? ["", "Blocked:", ...plan.blockers.map((blocker) => `  - ${blocker}`)]
      : []),
    ...(plan.blockers.length > 0 ? ["", ...stopServiceSteps(input)] : []),
  ].join("\n");
}

export function formatNextSteps(input: Instructions): string {
  const { plan, platform } = input;
  const target = homeOption(input, plan.target);
  const unit =
    platform === "darwin"
      ? BOOT_SERVICE.launchdLabel
      : platform === "win32"
        ? BOOT_SERVICE.windowsTaskFile
        : BOOT_SERVICE.systemdUnit;
  const sourceBase = homeOption(input, plan.source);
  const unitsOf = (home: string | undefined) =>
    plan.services.filter((service) => servedHome(service) === home);
  const sourceUnits = unitsOf(plan.source);
  const unknown = unitsOf(undefined);
  const others = plan.services.filter(
    (service) => !serves(service, plan.source) && !serves(service, plan.target),
  );
  const uninstall = `${CLI_NAME} service uninstall ${sourceBase}`;
  // `service` commands refuse a home that two units serve.
  const duplicateOf = (home: string) => {
    const units = unitsOf(home).map(({ unitPath }) => unitPath);
    return units.length > 1
      ? `Two services are installed for ${home}: ${units.join(" and ")}. Stop one of them and delete its service file.`
      : undefined;
  };
  const sourceDuplicate = duplicateOf(plan.source);
  const targetDuplicate = duplicateOf(plan.target);
  return [
    "Next:",
    ...(sourceDuplicate !== undefined
      ? [`  1. ${sourceDuplicate}`, `     Then remove the other one; its data stays: ${uninstall}`]
      : sourceUnits.length > 0
        ? [`  1. Remove the old service; its data stays: ${uninstall}`]
        : unknown.length === 0
          ? [`  1. No service uses ${plan.source}. Close the old desktop app if it runs.`]
          : ["  1. Close the old desktop app if it runs."]),
    ...unknown.map(
      ({ unitPath }) =>
        `     Could not tell which directory ${unitPath} serves. Check it, and remove that service if it uses ${plan.source}.`,
    ),
    ...(targetDuplicate === undefined ? [] : [`     ${targetDuplicate}`]),
    ...others.map(
      ({ unitPath, baseDir }) =>
        `     ${unitPath} serves ${baseDir}, not the copied data. Only one service can be installed, so decide which one to keep.`,
    ),
    `  2. Install and start the new one (${unit}): ${CLI_NAME} service install ${target}`,
    `  3. Check it: ${CLI_NAME} status ${target}`,
    "",
    `To go back: run \`${CLI_NAME} service uninstall ${target}\`, then \`${LEGACY_CLI_NAME} service install ${sourceBase}\` from the old release.`,
    `${plan.source} is unchanged, but work done in ${plan.target} is not copied back.`,
    `Once ~/${DEFAULT_HOME_DIRNAME} has a database it is the default home; set KL42CODE_HOME=${hostShellWord(platform, plan.source)} to use the old one with \`${CLI_NAME}\`.`,
  ].join("\n");
}

const migrateFlags = {
  from: Flag.String("from").pipe(
    Flag.withDescription(`T3 Code data directory to copy. Defaults to ~/${LEGACY_HOME_DIRNAME}.`),
    Flag.optional,
  ),
  to: Flag.String("to").pipe(
    Flag.withDescription(
      `${PRODUCT_NAME} data directory to create. Defaults to ~/${DEFAULT_HOME_DIRNAME}.`,
    ),
    Flag.optional,
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Report what would happen and change nothing. This is the default."),
    Flag.withDefault(false),
  ),
  apply: Flag.Boolean("apply").pipe(
    Flag.withDescription("Copy the data. The source is only read."),
    Flag.withDefault(false),
  ),
  replaceTarget: Flag.Boolean("replace-target").pipe(
    Flag.withDescription("Move data the target already has aside first. Nothing is deleted."),
    Flag.withDefault(false),
  ),
} as const;

export const migrateFromT3Command = Command.make("migrate-from-t3", migrateFlags).pipe(
  Command.withDescription(
    `Copy T3 Code data to ${PRODUCT_NAME}. Without --apply it only reports what it would do.`,
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (flags.apply && flags.dryRun) {
        return yield* new MigrateFromT3Error({ reason: "Pass either --dry-run or --apply." });
      }
      const home = yield* HostProcess.HomeDirectory;
      const platform = yield* HostProcess.Platform;
      const resolveHome = (value: Option.Option<string>, dirname: string) =>
        Option.match(value, {
          onNone: () => Effect.succeed(NodePath.join(home, dirname)),
          onSome: expandHomePath,
        });
      const plan = yield* planMigration({
        from: yield* resolveHome(flags.from, LEGACY_HOME_DIRNAME),
        to: yield* resolveHome(flags.to, DEFAULT_HOME_DIRNAME),
        replaceTarget: flags.replaceTarget,
      });
      const env = yield* HostProcess.Environment;
      yield* Console.log(formatPlan({ platform, plan, env }));
      if (!flags.apply) {
        yield* Console.log(
          plan.blockers.length > 0
            ? "\nDry run: nothing was changed. --apply would refuse until the blockers are resolved."
            : "\nDry run: nothing was changed. Add --apply to copy the data.",
        );
        return;
      }
      if (plan.blockers.length > 0) {
        return yield* new MigrateFromT3Error({ reason: "Not migrated. Nothing was changed." });
      }
      yield* Console.log("\nCopying. A large database can take several minutes to check.");
      const { skipped, aside } = yield* applyMigration(plan);
      yield* Console.log(
        [
          `\nCopied ${plan.source} to ${plan.target}.`,
          ...(aside === undefined ? [] : [`The target's previous data is in ${aside}.`]),
          ...(skipped.length === 0 ? [] : [`Skipped sockets and pipes: ${skipped.join(", ")}`]),
          "",
          formatNextSteps({ platform, plan }),
        ].join("\n"),
      );
    }).pipe(Effect.provide(ProcessRunner.layer)),
  ),
);
