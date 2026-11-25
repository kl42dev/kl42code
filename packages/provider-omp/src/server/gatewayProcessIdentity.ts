// @effect-diagnostics nodeBuiltinImport:off -- hostname binds identity records to the local host and lstat/O_NOFOLLOW/fstat enforce the private record ownership boundary.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { OMP_GATEWAY_PROTOCOL } from "./gatewayProtocol.ts";
import type { OmpGatewayDeadlineFactory } from "./gatewayProcess.ts";

const PositiveProcessId = Schema.Int.check(
  Schema.isBetween({ minimum: 2, maximum: Number.MAX_SAFE_INTEGER }),
);

const ManagedGatewayChildRecordSchema = Schema.Struct({
  version: Schema.Literal(1),
  profileId: Schema.String,
  childGeneration: Schema.Int.check(Schema.isGreaterThan(0)),
  pid: PositiveProcessId,
  pgid: PositiveProcessId,
  startIdentity: Schema.String.check(Schema.isMinLength(1)),
  ownerPid: PositiveProcessId,
  ownerStartIdentity: Schema.String.check(Schema.isMinLength(1)),
  hostname: Schema.String.check(Schema.isMinLength(1)),
});
export type ManagedGatewayChildRecord = typeof ManagedGatewayChildRecordSchema.Type;

const ChildRecordJson = Schema.fromJsonString(ManagedGatewayChildRecordSchema);
const decodeChildRecord = Schema.decodeUnknownResult(ChildRecordJson, {
  onExcessProperty: "error",
});
const encodeChildRecord = Schema.encodeSync(ChildRecordJson);

export interface ManagedGatewayProcessObservation {
  readonly pid: number;
  readonly pgid: number;
  readonly startIdentity: string;
  readonly zombie: boolean;
}

export type ManagedGatewayProcessObserveResult =
  | { readonly status: "alive"; readonly observation: ManagedGatewayProcessObservation }
  | { readonly status: "not-found" }
  | { readonly status: "unknown"; readonly cause?: unknown };

export interface ManagedGatewayProcessInspector {
  readonly hostname: string;
  readonly currentOwnerPid: number;
  readonly observe: (pid: number) => Effect.Effect<ManagedGatewayProcessObserveResult>;
  readonly signalGroup: (pgid: number, signal: NodeJS.Signals) => boolean;
  readonly signalProcess: (pid: number, signal: NodeJS.Signals) => boolean;
}

export const ManagedGatewayChildRecoveryReason = Schema.Literals([
  "corrupt-record",
  "foreign-host",
  "owner-alive",
  "still-alive",
  "identity-unavailable",
  "unsupported-platform",
]);
export type ManagedGatewayChildRecoveryReason = typeof ManagedGatewayChildRecoveryReason.Type;

export class ManagedGatewayChildRecoveryError extends Schema.TaggedError<
  ManagedGatewayChildRecoveryError,
  { readonly brand: unique symbol }
>()("ManagedGatewayChildRecoveryError", {
  reason: ManagedGatewayChildRecoveryReason,
  recordPath: Schema.optionalKey(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const location = this.recordPath ?? OMP_GATEWAY_PROTOCOL.childPidRecordFileName;
    switch (this.reason) {
      case "corrupt-record":
        return `Managed gateway child identity record at ${location} is invalid, symlinked, or has unsafe permissions; refusing replacement or cleanup. Verify no previous gateway child is running, remove ${location}, and retry.`;
      case "foreign-host":
        return `Managed gateway child identity record at ${location} belongs to a different host.`;
      case "owner-alive":
        return `Another live T3 server owns the managed gateway child process recorded at ${location}.`;
      case "still-alive":
        return `Could not confirm the previous managed gateway child process recorded at ${location} exited.`;
      case "identity-unavailable":
        return `Could not verify whether the previous managed gateway child process has exited (process inspection failed or timed out). Check ${location}, stop the recorded process if it is still running, and retry.`;
      case "unsupported-platform":
        return "Managed gateway child identity verification is unsupported on this platform.";
    }
  }
}

const isPlatformError = (value: unknown): value is PlatformError.PlatformError =>
  Predicate.isTagged(value, "PlatformError");

// Internal helper already covered by the enclosing ManagedGatewayIdentity span.
const readStreamText = Effect.fnUntraced(function* <E>(stream: Stream.Stream<Uint8Array, E>) {
  const decoder = new TextDecoder();
  let out = "";
  yield* stream.pipe(
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        out += decoder.decode(chunk, { stream: true });
      }),
    ),
  );
  out += decoder.decode();
  return out;
});

// ps lstart needs C locale and UTC for stable parsing.
const DARWIN_PS_LINE =
  /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s*$/;

function parseDarwinPsObservation(output: string): ManagedGatewayProcessObservation | undefined {
  for (const line of output.split("\n")) {
    const match = DARWIN_PS_LINE.exec(line);
    if (match === null) continue;
    const pid = Number(match[1]);
    const pgid = Number(match[2]);
    const stat = match[3]!;
    const lstart = match[4]!;
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(pgid)) continue;
    return {
      pid,
      pgid,
      zombie: stat.startsWith("Z"),
      startIdentity: `darwin:${lstart}`,
    };
  }
  return undefined;
}

export const makePosixProcessInspector = Effect.fn("ManagedGatewayIdentity.makeInspector")(
  function* (options?: {
    readonly observeTimeout?: Effect.Effect<void>;
  }): Effect.fn.Return<
    ManagedGatewayProcessInspector,
    never,
    FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
  > {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const platform = yield* HostProcess.Platform;
    const hostname = NodeOS.hostname();
    const linuxBootId =
      platform === "linux"
        ? yield* fs.readFileString("/proc/sys/kernel/random/boot_id").pipe(
            Effect.map((s) => s.trim()),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined;

    const observe = (pid: number): Effect.Effect<ManagedGatewayProcessObserveResult> => {
      if (!Number.isSafeInteger(pid) || pid <= 1) {
        return Effect.succeed({ status: "unknown" });
      }
      if (platform === "linux") {
        if (linuxBootId === undefined || linuxBootId.length === 0) {
          return Effect.succeed({ status: "unknown" });
        }
        return fs.readFileString(`/proc/${pid}/stat`).pipe(
          Effect.map((stat): ManagedGatewayProcessObserveResult => {
            const close = stat.lastIndexOf(")");
            if (close < 0) return { status: "unknown" };
            const fields = stat
              .slice(close + 2)
              .trim()
              .split(/\s+/);
            const state = fields[0];
            const pgid = Number(fields[2]);
            const ticks = fields[19];
            if (state === undefined || !Number.isSafeInteger(pgid) || ticks === undefined) {
              return { status: "unknown" };
            }
            return {
              status: "alive",
              observation: {
                pid,
                pgid,
                zombie: state === "Z",
                startIdentity: `linux:${linuxBootId}:${ticks}`,
              },
            };
          }),
          Effect.catch((cause): Effect.Effect<ManagedGatewayProcessObserveResult> => {
            if (isPlatformError(cause) && cause.reason._tag === "NotFound") {
              return Effect.succeed({ status: "not-found" });
            }
            return Effect.succeed({ status: "unknown", cause });
          }),
        );
      }
      if (platform === "darwin") {
        const probe = Effect.scoped(
          Effect.gen(function* () {
            const proc = yield* spawner.spawn(
              ChildProcess.make(
                "/bin/ps",
                ["-ww", "-o", "pid=,pgid=,stat=,lstart=", "-p", String(pid)],
                {
                  env: { LC_ALL: "C", TZ: "UTC" },
                  extendEnv: true,
                  stdin: "ignore",
                },
              ),
            );
            const [stdout, stderr, exitCode] = yield* Effect.all(
              [readStreamText(proc.stdout), readStreamText(proc.stderr), proc.exitCode],
              { concurrency: "unbounded" },
            );
            if (Number(exitCode) === 0) {
              const parsed = parseDarwinPsObservation(stdout);
              if (parsed !== undefined && parsed.pid === pid) {
                return {
                  status: "alive",
                  observation: parsed,
                } satisfies ManagedGatewayProcessObserveResult;
              }
              return { status: "unknown" } satisfies ManagedGatewayProcessObserveResult;
            }
            // On macOS, `ps -p <pid>` exits 1 with empty stdout and stderr when the PID does not exist.
            if (Number(exitCode) === 1 && stdout.trim() === "" && stderr.trim() === "") {
              return { status: "not-found" } satisfies ManagedGatewayProcessObserveResult;
            }
            return { status: "unknown" } satisfies ManagedGatewayProcessObserveResult;
          }),
        );
        const deadline = options?.observeTimeout ?? Effect.sleep(Duration.seconds(5));
        return Effect.raceFirst(
          probe,
          Effect.as(deadline, { status: "unknown" } satisfies ManagedGatewayProcessObserveResult),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed({
              status: "unknown",
              cause,
            } satisfies ManagedGatewayProcessObserveResult),
          ),
        );
      }
      return Effect.succeed({ status: "unknown" });
    };

    const signalGroup = (pgid: number, signal: NodeJS.Signals): boolean => {
      try {
        signalProcessGroup(pgid, signal);
        return true;
      } catch {
        return false;
      }
    };

    const signalProcess = (pid: number, signal: NodeJS.Signals): boolean => {
      if (!Number.isSafeInteger(pid) || pid <= 1) return false;
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    };

    return {
      hostname,
      currentOwnerPid: process.pid,
      observe,
      signalGroup,
      signalProcess,
    };
  },
);

function matchesRecordedChild(
  observed: ManagedGatewayProcessObservation | undefined,
  record: ManagedGatewayChildRecord,
): boolean {
  return (
    observed !== undefined &&
    !observed.zombie &&
    observed.pid === record.pid &&
    observed.pgid === record.pgid &&
    observed.startIdentity === record.startIdentity
  );
}

const MAX_IDENTITY_RECORD_BYTES = 16 * 1024;
const identityUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

function hasErrnoCode(cause: unknown, code: string): boolean {
  return cause instanceof Error && "code" in cause && cause.code === code;
}

function isValidPrivateRecordStat(stat: NodeFS.Stats): boolean {
  if (!stat.isFile()) return false;
  if (typeof process.geteuid === "function" && stat.uid !== process.geteuid()) return false;
  if ((stat.mode & 0o777) !== 0o600) return false;
  return true;
}

type ReadIdentityRecordResult =
  | { readonly kind: "missing" }
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "corrupt"; readonly cause?: unknown };

function readIdentityRecordFile(recordPath: string): ReadIdentityRecordResult {
  let lstat: NodeFS.Stats;
  try {
    lstat = NodeFS.lstatSync(recordPath);
  } catch (cause) {
    if (hasErrnoCode(cause, "ENOENT")) return { kind: "missing" };
    return { kind: "corrupt", cause };
  }
  if (!isValidPrivateRecordStat(lstat) || lstat.size > MAX_IDENTITY_RECORD_BYTES) {
    return { kind: "corrupt" };
  }
  const openFlags =
    NodeFS.constants.O_RDONLY |
    (NodeFS.constants.O_NONBLOCK ?? 0) |
    (NodeFS.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = NodeFS.openSync(recordPath, openFlags);
  } catch (cause) {
    if (hasErrnoCode(cause, "ENOENT")) return { kind: "missing" };
    return { kind: "corrupt", cause };
  }
  try {
    const fstat = NodeFS.fstatSync(fd);
    if (!isValidPrivateRecordStat(fstat) || fstat.size > MAX_IDENTITY_RECORD_BYTES) {
      return { kind: "corrupt" };
    }
    const buf = Buffer.allocUnsafe(fstat.size);
    let offset = 0;
    while (offset < fstat.size) {
      const n = NodeFS.readSync(fd, buf, offset, fstat.size - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    if (offset !== fstat.size) {
      return { kind: "corrupt" };
    }
    return { kind: "ok", text: identityUtf8Decoder.decode(buf) };
  } catch (cause) {
    return { kind: "corrupt", cause };
  } finally {
    try {
      NodeFS.closeSync(fd);
    } catch {}
  }
}

export const recordManagedGatewayChild = Effect.fn("ManagedGatewayIdentity.recordChild")(
  function* (input: {
    readonly profileDir: string;
    readonly profileId: string;
    readonly childGeneration: number;
    readonly pid: number;
    readonly inspector?: ManagedGatewayProcessInspector;
  }): Effect.fn.Return<
    {
      readonly record: ManagedGatewayChildRecord;
      readonly removeIfMatching: Effect.Effect<void>;
    },
    ManagedGatewayChildRecoveryError,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  > {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const recordPath = path.join(input.profileDir, OMP_GATEWAY_PROTOCOL.childPidRecordFileName);
    if (input.inspector === undefined && platform !== "linux" && platform !== "darwin") {
      return yield* new ManagedGatewayChildRecoveryError({
        reason: "unsupported-platform",
        recordPath,
      });
    }
    const inspector = input.inspector ?? (yield* makePosixProcessInspector());
    const ownerRes = yield* inspector.observe(inspector.currentOwnerPid);
    const childRes = yield* inspector.observe(input.pid);
    if (
      ownerRes.status !== "alive" ||
      ownerRes.observation.zombie ||
      childRes.status !== "alive" ||
      childRes.observation.zombie ||
      childRes.observation.pgid <= 1
    ) {
      return yield* new ManagedGatewayChildRecoveryError({
        reason: "identity-unavailable",
        recordPath,
      });
    }
    const owner = ownerRes.observation;
    const child = childRes.observation;
    const record: ManagedGatewayChildRecord = {
      version: 1,
      profileId: input.profileId,
      childGeneration: input.childGeneration,
      pid: child.pid,
      pgid: child.pgid,
      startIdentity: child.startIdentity,
      ownerPid: owner.pid,
      ownerStartIdentity: owner.startIdentity,
      hostname: inspector.hostname,
    };
    const existingCheck = yield* Effect.sync(() => readIdentityRecordFile(recordPath));
    if (existingCheck.kind === "corrupt") {
      return yield* new ManagedGatewayChildRecoveryError({
        reason: "corrupt-record",
        recordPath,
        ...(existingCheck.cause === undefined ? {} : { cause: existingCheck.cause }),
      });
    }
    yield* writeFileStringAtomically({
      filePath: recordPath,
      contents: encodeChildRecord(record),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new ManagedGatewayChildRecoveryError({
            reason: "identity-unavailable",
            recordPath,
            cause,
          }),
      ),
    );
    yield* fs.chmod(recordPath, 0o600).pipe(Effect.ignore);

    const removeIfMatching = Effect.gen(function* () {
      const read = yield* Effect.sync(() => readIdentityRecordFile(recordPath));
      if (read.kind !== "ok") return;
      const decoded = decodeChildRecord(read.text);
      if (
        Result.isSuccess(decoded) &&
        decoded.success.pid === record.pid &&
        decoded.success.startIdentity === record.startIdentity &&
        decoded.success.childGeneration === record.childGeneration
      ) {
        yield* fs.remove(recordPath, { force: true }).pipe(Effect.ignore);
      }
    });

    return { record, removeIfMatching };
  },
);

export type EnsureChildGoneResult =
  | { readonly status: "none" }
  | { readonly status: "already-gone"; readonly record: ManagedGatewayChildRecord }
  | { readonly status: "terminated"; readonly record: ManagedGatewayChildRecord };

export const ensureManagedGatewayChildGone = Effect.fn("ManagedGatewayIdentity.ensureGone")(
  function* (input: {
    readonly profileDir: string;
    readonly inspector?: ManagedGatewayProcessInspector;
    readonly deadlineFactory?: OmpGatewayDeadlineFactory;
  }): Effect.fn.Return<
    EnsureChildGoneResult,
    ManagedGatewayChildRecoveryError,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  > {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const recordPath = path.join(input.profileDir, OMP_GATEWAY_PROTOCOL.childPidRecordFileName);

    const read = yield* Effect.sync(() => readIdentityRecordFile(recordPath));
    if (read.kind === "missing") {
      return { status: "none" };
    }
    if (input.inspector === undefined && platform !== "linux" && platform !== "darwin") {
      return yield* new ManagedGatewayChildRecoveryError({
        reason: "unsupported-platform",
        recordPath,
      });
    }
    if (read.kind === "corrupt") {
      return yield* new ManagedGatewayChildRecoveryError({
        reason: "corrupt-record",
        recordPath,
        ...(read.cause === undefined ? {} : { cause: read.cause }),
      });
    }
    const decoded = decodeChildRecord(read.text);
    if (Result.isFailure(decoded)) {
      return yield* new ManagedGatewayChildRecoveryError({
        reason: "corrupt-record",
        recordPath,
      });
    }
    const record = decoded.success;
    const inspector = input.inspector ?? (yield* makePosixProcessInspector());

    if (record.hostname !== inspector.hostname) {
      return yield* new ManagedGatewayChildRecoveryError({
        reason: "foreign-host",
        recordPath,
      });
    }
    const observeChild = Effect.fnUntraced(function* (pid: number) {
      const res = yield* inspector.observe(pid);
      if (res.status === "unknown") {
        return yield* new ManagedGatewayChildRecoveryError({
          reason: "identity-unavailable",
          recordPath,
          ...(res.cause === undefined ? {} : { cause: res.cause }),
        });
      }
      return res.status === "alive" ? res.observation : undefined;
    });

    if (record.ownerPid !== inspector.currentOwnerPid) {
      const ownerObserved = yield* observeChild(record.ownerPid);
      if (
        ownerObserved !== undefined &&
        !ownerObserved.zombie &&
        ownerObserved.startIdentity === record.ownerStartIdentity
      ) {
        return yield* new ManagedGatewayChildRecoveryError({
          reason: "owner-alive",
          recordPath,
        });
      }
    }

    const observed = yield* observeChild(record.pid);
    if (!matchesRecordedChild(observed, record)) {
      yield* fs.remove(recordPath, { force: true }).pipe(Effect.ignore);
      return { status: "already-gone", record };
    }

    // Signal ONLY after confirming pid + pgid + startIdentity still match the recorded child.
    if (!inspector.signalGroup(record.pgid, "SIGTERM")) {
      inspector.signalProcess(record.pid, "SIGTERM");
    }

    const customGrace = input.deadlineFactory?.(
      "terminate-grace",
      OMP_GATEWAY_PROTOCOL.terminationGraceMs,
    );
    if (customGrace !== undefined) {
      yield* customGrace;
    } else {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (!matchesRecordedChild(yield* observeChild(record.pid), record)) {
          yield* fs.remove(recordPath, { force: true }).pipe(Effect.ignore);
          return { status: "terminated", record };
        }
        yield* Effect.sleep(Duration.millis(25));
      }
    }

    // Re-verify exact start identity before escalating to SIGKILL so a recycled PID is never hit.
    if (matchesRecordedChild(yield* observeChild(record.pid), record)) {
      if (!inspector.signalGroup(record.pgid, "SIGKILL")) {
        inspector.signalProcess(record.pid, "SIGKILL");
      }
      if (customGrace === undefined) {
        for (let attempt = 0; attempt < 40; attempt += 1) {
          if (!matchesRecordedChild(yield* observeChild(record.pid), record)) {
            break;
          }
          yield* Effect.sleep(Duration.millis(25));
        }
      }
    }

    if (matchesRecordedChild(yield* observeChild(record.pid), record)) {
      return yield* new ManagedGatewayChildRecoveryError({
        reason: "still-alive",
        recordPath,
      });
    }
    yield* fs.remove(recordPath, { force: true }).pipe(Effect.ignore);
    return { status: "terminated", record };
  },
);

export const ensureAllManagedGatewayChildrenGone = Effect.fn(
  "ManagedGatewayIdentity.ensureAllGone",
)(function* (input: {
  readonly stateDir: string;
  readonly inspector?: ManagedGatewayProcessInspector;
  readonly deadlineFactory?: OmpGatewayDeadlineFactory;
}): Effect.fn.Return<
  void,
  ManagedGatewayChildRecoveryError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = path.join(input.stateDir, OMP_GATEWAY_PROTOCOL.privateProfileSubpath);
  const entries = yield* fs.readDirectory(baseDir).pipe(Effect.orElseSucceed(() => []));
  for (const entry of entries) {
    const profileDir = path.join(baseDir, entry);
    const stat = yield* fs.stat(profileDir).pipe(Effect.orElseSucceed(() => null));
    if (stat === null || stat.type !== "Directory") continue;
    yield* ensureManagedGatewayChildGone({
      profileDir,
      ...(input.inspector === undefined ? {} : { inspector: input.inspector }),
      ...(input.deadlineFactory === undefined ? {} : { deadlineFactory: input.deadlineFactory }),
    });
  }
});

export class ManagedGatewayProfileLeaseError extends Schema.TaggedError<
  ManagedGatewayProfileLeaseError,
  { readonly brand: unique symbol }
>()("ManagedGatewayProfileLeaseError", {
  reason: Schema.Literals([
    "profile-lease-held",
    "invalid-lock-file",
    "lease-unavailable",
    "unsupported-platform",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "profile-lease-held":
        return "Another process holds the exclusive OS lease on the private Claude profile.";
      case "invalid-lock-file":
        return "The private Claude profile lock file is invalid or not owned by this user.";
      case "lease-unavailable":
        return "Could not acquire the exclusive OS lease on the private Claude profile.";
      case "unsupported-platform":
        return "Exclusive OS profile lease acquisition is unsupported on this platform.";
    }
  }
}

const PROFILE_LEASE_PYTHON_SCRIPT = [
  "import errno, fcntl, os, stat, sys",
  "path = sys.argv[1]",
  "flags = os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0)",
  "try:",
  "    fd = os.open(path, flags, 0o600)",
  "except OSError:",
  "    sys.exit(12)",
  "try:",
  "    st = os.fstat(fd)",
  "    if not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid():",
  "        sys.exit(12)",
  "    os.fchmod(fd, 0o600)",
  "    try:",
  "        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)",
  "    except OSError as e:",
  "        if e.errno in (errno.EACCES, errno.EAGAIN):",
  "            sys.exit(11)",
  "        sys.exit(13)",
  "    sys.stdout.write('locked\\n')",
  "    sys.stdout.flush()",
  "    sys.stdin.read()",
  "finally:",
  "    os.close(fd)",
].join("\n");

const resolveLeasePython = Effect.fnUntraced(function* (env: NodeJS.ProcessEnv) {
  const platform = yield* HostProcess.Platform;
  if (platform !== "linux" && platform !== "darwin") {
    return null;
  }
  for (const candidate of [
    ...(platform === "darwin"
      ? [
          "/opt/homebrew/bin/python3.14",
          "/opt/homebrew/bin/python3.13",
          "/opt/homebrew/bin/python3.12",
          "/opt/homebrew/bin/python3",
          "/usr/bin/python3",
        ]
      : []),
    "python3.14",
    "python3.13",
    "python3.12",
    "python3",
  ]) {
    const resolved = yield* resolveCommandPath(candidate, { env }).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (resolved !== null) return resolved;
  }
  return null;
});

/**
 * Acquires the same exclusive non-blocking POSIX `flock(2)` lease on `<profileDir>/profile.lock`
 * required by `R-LAUNCH-3` / `R-AUTH-8`, holding it for the lifetime of the caller's scope.
 */
export const acquireManagedGatewayProfileLease = Effect.fn("ManagedGatewayIdentity.acquireLease")(
  function* (input: {
    readonly profileDir: string;
    readonly env?: NodeJS.ProcessEnv;
  }): Effect.fn.Return<
    void,
    ManagedGatewayProfileLeaseError,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
  > {
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const platform = yield* HostProcess.Platform;
    const scope = yield* Effect.scope;
    if (platform !== "linux" && platform !== "darwin") {
      return yield* new ManagedGatewayProfileLeaseError({ reason: "unsupported-platform" });
    }
    const env = input.env ?? process.env;
    const python = yield* resolveLeasePython(env);
    if (python === null) {
      return yield* new ManagedGatewayProfileLeaseError({ reason: "lease-unavailable" });
    }

    const lockPath = path.join(input.profileDir, OMP_GATEWAY_PROTOCOL.profileLeaseFileName);
    const child = yield* spawner
      .spawn(
        ChildProcess.make(python, ["-c", PROFILE_LEASE_PYTHON_SCRIPT, lockPath], {
          env,
          extendEnv: true,
          stdin: { stream: "pipe", endOnDone: true },
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) => new ManagedGatewayProfileLeaseError({ reason: "lease-unavailable", cause }),
        ),
      );

    const stdinQueue = yield* Queue.bounded<Uint8Array, Cause.Done>(1);
    const locked = yield* Deferred.make<void, ManagedGatewayProfileLeaseError>();

    yield* Stream.fromQueue(stdinQueue).pipe(
      Stream.run(child.stdin),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkIn(scope));

    yield* Effect.gen(function* () {
      const decoder = new TextDecoder();
      let buf = "";
      yield* child.stdout.pipe(
        Stream.runForEach((chunk) =>
          Effect.gen(function* () {
            buf += decoder.decode(chunk, { stream: true });
            if (buf.includes("locked\n")) {
              yield* Deferred.succeed(locked, undefined);
            }
          }),
        ),
      );
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          if (yield* Deferred.isDone(locked)) return;
          const code = yield* child.exitCode.pipe(Effect.orElseSucceed(() => -1));
          const reason =
            Number(code) === 11
              ? ("profile-lease-held" as const)
              : Number(code) === 12
                ? ("invalid-lock-file" as const)
                : ("lease-unavailable" as const);
          yield* Deferred.fail(locked, new ManagedGatewayProfileLeaseError({ reason }));
        }).pipe(Effect.ignore),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    );

    yield* Scope.addFinalizer(
      scope,
      Effect.gen(function* () {
        yield* Queue.end(stdinQueue).pipe(Effect.ignore);
        yield* child.exitCode.pipe(Effect.ignore);
      }).pipe(Effect.uninterruptible),
    );

    yield* Deferred.await(locked);
  },
);
