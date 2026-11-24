// @effect-diagnostics nodeBuiltinImport:off -- hostname binds crash-safe child identity records to the local host.
import * as NodeOS from "node:os";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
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

export interface ManagedGatewayProcessInspector {
  readonly hostname: string;
  readonly currentOwnerPid: number;
  readonly observe: (pid: number) => Effect.Effect<ManagedGatewayProcessObservation | undefined>;
  readonly signalGroup: (pgid: number, signal: NodeJS.Signals) => boolean;
  readonly signalProcess: (pid: number, signal: NodeJS.Signals) => boolean;
}

export class ManagedGatewayChildRecoveryError extends Schema.TaggedError<
  ManagedGatewayChildRecoveryError,
  { readonly brand: unique symbol }
>()("ManagedGatewayChildRecoveryError", {
  reason: Schema.Literals([
    "corrupt-record",
    "foreign-host",
    "owner-alive",
    "still-alive",
    "identity-unavailable",
    "unsupported-platform",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "corrupt-record":
        return "Managed gateway child identity record is corrupt; refusing replacement or cleanup.";
      case "foreign-host":
        return "Managed gateway child identity record belongs to a different host.";
      case "owner-alive":
        return "Another live T3 server owns the managed gateway child process.";
      case "still-alive":
        return "Could not confirm the previous managed gateway child process exited.";
      case "identity-unavailable":
        return "Could not observe the managed gateway child process start identity.";
      case "unsupported-platform":
        return "Managed gateway child identity verification is unsupported on this platform.";
    }
  }
}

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
  function* (): Effect.fn.Return<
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

    const observe = (pid: number): Effect.Effect<ManagedGatewayProcessObservation | undefined> => {
      if (!Number.isSafeInteger(pid) || pid <= 1) return Effect.undefined;
      if (platform === "linux") {
        if (linuxBootId === undefined) return Effect.undefined;
        return fs.readFileString(`/proc/${pid}/stat`).pipe(
          Effect.map((stat) => {
            const close = stat.lastIndexOf(")");
            if (close < 0) return undefined;
            const fields = stat
              .slice(close + 2)
              .trim()
              .split(/\s+/);
            const state = fields[0];
            const pgid = Number(fields[2]);
            const ticks = fields[19];
            if (state === undefined || !Number.isSafeInteger(pgid) || ticks === undefined) {
              return undefined;
            }
            return {
              pid,
              pgid,
              zombie: state === "Z",
              startIdentity: `linux:${linuxBootId}:${ticks}`,
            } satisfies ManagedGatewayProcessObservation;
          }),
          Effect.orElseSucceed(() => undefined),
        );
      }
      if (platform === "darwin") {
        return spawner
          .string(
            ChildProcess.make(
              "/bin/ps",
              ["-ww", "-o", "pid=,pgid=,stat=,lstart=", "-p", String(pid)],
              {
                env: { LC_ALL: "C", TZ: "UTC" },
                extendEnv: true,
                stdin: "ignore",
                stderr: "ignore",
              },
            ),
          )
          .pipe(
            Effect.timeout("5 seconds"),
            Effect.map(parseDarwinPsObservation),
            Effect.orElseSucceed(() => undefined),
          );
      }
      return Effect.undefined;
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
    if (input.inspector === undefined && platform !== "linux" && platform !== "darwin") {
      return yield* new ManagedGatewayChildRecoveryError({ reason: "unsupported-platform" });
    }
    const inspector = input.inspector ?? (yield* makePosixProcessInspector());
    const owner = yield* inspector.observe(inspector.currentOwnerPid);
    const child = yield* inspector.observe(input.pid);
    if (
      owner === undefined ||
      owner.zombie ||
      child === undefined ||
      child.zombie ||
      child.pgid <= 1
    ) {
      return yield* new ManagedGatewayChildRecoveryError({ reason: "identity-unavailable" });
    }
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
    const recordPath = path.join(input.profileDir, OMP_GATEWAY_PROTOCOL.childPidRecordFileName);
    yield* writeFileStringAtomically({
      filePath: recordPath,
      contents: encodeChildRecord(record),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) => new ManagedGatewayChildRecoveryError({ reason: "identity-unavailable", cause }),
      ),
    );
    yield* fs.chmod(recordPath, 0o600).pipe(Effect.ignore);

    const removeIfMatching = Effect.gen(function* () {
      const text = yield* fs.readFileString(recordPath).pipe(Effect.orElseSucceed(() => null));
      if (text === null) return;
      const decoded = decodeChildRecord(text);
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

    const exists = yield* fs.exists(recordPath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return { status: "none" };
    }
    if (input.inspector === undefined && platform !== "linux" && platform !== "darwin") {
      return yield* new ManagedGatewayChildRecoveryError({ reason: "unsupported-platform" });
    }
    const text = yield* fs
      .readFileString(recordPath)
      .pipe(
        Effect.mapError(
          (cause) => new ManagedGatewayChildRecoveryError({ reason: "corrupt-record", cause }),
        ),
      );
    const decoded = decodeChildRecord(text);
    if (Result.isFailure(decoded)) {
      return yield* new ManagedGatewayChildRecoveryError({ reason: "corrupt-record" });
    }
    const record = decoded.success;
    const inspector = input.inspector ?? (yield* makePosixProcessInspector());

    if (record.hostname !== inspector.hostname) {
      return yield* new ManagedGatewayChildRecoveryError({ reason: "foreign-host" });
    }
    if (record.ownerPid !== inspector.currentOwnerPid) {
      const ownerObserved = yield* inspector.observe(record.ownerPid);
      if (
        ownerObserved !== undefined &&
        !ownerObserved.zombie &&
        ownerObserved.startIdentity === record.ownerStartIdentity
      ) {
        return yield* new ManagedGatewayChildRecoveryError({ reason: "owner-alive" });
      }
    }

    const observed = yield* inspector.observe(record.pid);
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
        if (!matchesRecordedChild(yield* inspector.observe(record.pid), record)) {
          yield* fs.remove(recordPath, { force: true }).pipe(Effect.ignore);
          return { status: "terminated", record };
        }
        yield* Effect.sleep(Duration.millis(25));
      }
    }

    // Re-verify exact start identity before escalating to SIGKILL so a recycled PID is never hit.
    if (matchesRecordedChild(yield* inspector.observe(record.pid), record)) {
      if (!inspector.signalGroup(record.pgid, "SIGKILL")) {
        inspector.signalProcess(record.pid, "SIGKILL");
      }
      if (customGrace === undefined) {
        for (let attempt = 0; attempt < 40; attempt += 1) {
          if (!matchesRecordedChild(yield* inspector.observe(record.pid), record)) {
            break;
          }
          yield* Effect.sleep(Duration.millis(25));
        }
      }
    }

    if (matchesRecordedChild(yield* inspector.observe(record.pid), record)) {
      return yield* new ManagedGatewayChildRecoveryError({ reason: "still-alive" });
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
