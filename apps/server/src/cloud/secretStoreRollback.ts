// @effect-diagnostics nodeBuiltinImport:off - A rollback probe reads the exact installed executable and writes a migration-ledger-only SQLite fixture.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  recordedMigrations,
  resolveCanonicalDatabasePath,
} from "../persistence/databaseMigrationHead.ts";
import type * as ProcessRunner from "../processRunner.ts";
import type * as BootService from "./bootService.ts";
import { pinnedRuntimeCommand, pinnedRuntimePaths } from "./pinnedRuntime.ts";
import {
  inspectPinnedServiceExecutable,
  inspectServiceExecutable,
  readRuntimeCapabilities,
  readServicePreflightResult,
  RUNTIME_CAPABILITIES_ARGS,
  SERVICE_CAPABILITIES_TIMEOUT_MS,
  SERVICE_PREFLIGHT_TIMEOUT_MS,
  SERVICE_PROBE_MAX_BYTES,
  serviceExecutableMatches,
  servicePreflightArgs,
  type ServiceArtifactCommand,
} from "./serviceArtifactProbe.ts";
import { isExactServiceVersion, SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

class SecretStoreRollbackError extends Schema.TaggedError<
  SecretStoreRollbackError,
  { readonly brand: unique symbol }
>()("SecretStoreRollbackError", { reason: Schema.String }) {
  override get message(): string {
    return this.reason;
  }
}

type StoppedProof = Effect.Success<
  Effect.Success<ReturnType<typeof BootService.make>>["assertStoppedForMaintenance"]
>;

const probeArtifact = Effect.fn("SecretStoreRollback.probeArtifact")(function* (
  runner: ProcessRunner.ProcessRunner["Service"],
  artifact: ServiceArtifactCommand,
  expectedVersion: string | undefined,
  expectedStore: 1 | 2,
  assertUnchanged: () => Promise<boolean>,
  ledger: { readonly databasePath: string; readonly stateDir: string },
) {
  const fail = new SecretStoreRollbackError({
    reason:
      "The pinned runtime did not prove it can read the required store and current database schema.",
  });
  const run = (args: ReadonlyArray<string>, timeout: number) =>
    runner
      .run({
        command: artifact.command,
        args: [...artifact.args, ...args],
        ...(artifact.env === undefined ? {} : { env: artifact.env }),
        timeout,
        maxOutputBytes: SERVICE_PROBE_MAX_BYTES,
      })
      .pipe(Effect.mapError(() => fail));
  const supplied =
    expectedVersion === undefined
      ? yield* run(["--version"], SERVICE_CAPABILITIES_TIMEOUT_MS)
      : undefined;
  const version = expectedVersion ?? supplied?.stdout.trim();
  if (
    version === undefined ||
    !isExactServiceVersion(version) ||
    (supplied !== undefined && supplied.code !== 0)
  )
    return yield* fail;
  const capabilities = readRuntimeCapabilities(
    yield* run(RUNTIME_CAPABILITIES_ARGS, SERVICE_CAPABILITIES_TIMEOUT_MS),
  );
  if (capabilities.status !== "ready" || !capabilities.versions.includes(expectedStore))
    return yield* fail;
  const preflight = readServicePreflightResult(
    yield* run(
      servicePreflightArgs({
        ...ledger,
        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        supportsStateDir: true,
      }),
      SERVICE_PREFLIGHT_TIMEOUT_MS,
    ),
    SERVICE_LAUNCHER_PROTOCOL,
    version,
  );
  if (preflight?.status !== "ready" || !(yield* Effect.promise(assertUnchanged)))
    return yield* fail;
  return version;
});

export const proveSecretStoreRollback = Effect.fn("SecretStoreRollback.prove")(function* (input: {
  readonly baseDir: string;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly platform: NodeJS.Platform;
  readonly previousBuild?: string;
  readonly desktopRollback?: string;
  readonly recordedBuild?: string;
  readonly runner: ProcessRunner.ProcessRunner["Service"];
  readonly stopped: StoppedProof;
  readonly operation: "upgrade" | "downgrade" | "recover";
}) {
  const { stopped } = input;
  const fail = (reason: string) => new SecretStoreRollbackError({ reason });
  if (stopped.kind === "managed" && input.desktopRollback !== undefined) {
    return yield* fail("Use --previous-build <version> for a boot-service home.");
  }
  if (
    stopped.kind === "managed" &&
    input.operation === "downgrade" &&
    input.previousBuild === undefined
  ) {
    return yield* fail(
      "Pass --previous-build <version> to name the installed boot-service rollback runtime.",
    );
  }
  if (
    stopped.kind === "unmanaged" &&
    input.previousBuild === undefined &&
    input.desktopRollback === undefined &&
    input.recordedBuild === undefined
  )
    return undefined;

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // The pinned V1 preflight refuses a live V2 directory. Its database compatibility input is only the ledger.
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "t3-store-rollback-ledger-" });
  const databasePath = path.join(scratch, "statev2.sqlite");
  const ledger = { databasePath, stateDir: scratch };
  yield* Effect.try({
    try: () => {
      const currentPath =
        resolveCanonicalDatabasePath(input.dbPath).status === "missing"
          ? path.join(input.stateDir, "state.sqlite")
          : input.dbPath;
      const records = recordedMigrations(currentPath);
      if (
        records === null ||
        records.some(
          ({ id, name }) =>
            !Number.isSafeInteger(id) || id <= 0 || !/^[a-zA-Z0-9_]{1,160}$/.test(name),
        )
      )
        throw new Error("Unproved ledger.");
      NodeFS.closeSync(NodeFS.openSync(databasePath, "wx", 0o600));
      const database = new NodeSqlite.DatabaseSync(databasePath);
      try {
        database.exec(
          "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT NOT NULL)",
        );
        const insert = database.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
        for (const { id, name } of records) insert.run(id, name);
      } finally {
        database.close();
      }
    },
    catch: () => fail("Could not verify the current SQLite migration ledger."),
  });

  if (input.desktopRollback !== undefined) {
    const bundle = input.desktopRollback;
    if (input.platform !== "darwin" || !path.isAbsolute(bundle) || !bundle.endsWith(".app")) {
      return yield* fail(
        "Pass the absolute path to the stopped prior macOS .app with --desktop-rollback.",
      );
    }
    const proof = yield* Effect.tryPromise({
      try: async () => {
        if (NodeFS.realpathSync.native(bundle) !== bundle) throw new Error("Bundle redirects.");
        const binaries = path.join(bundle, "Contents", "MacOS");
        const entries = NodeFS.readdirSync(binaries, { withFileTypes: true }).filter((entry) =>
          entry.isFile(),
        );
        if (entries.length !== 1) throw new Error("Ambiguous executable.");
        const command = path.join(binaries, entries[0]!.name);
        const asar = path.join(bundle, "Contents", "Resources", "app.asar");
        const executable = await inspectServiceExecutable(command);
        const resources = await inspectServiceExecutable(asar);
        if (executable.path !== command || resources.path !== asar)
          throw new Error("Bundle redirects.");
        const entryPath = path.join(asar, "apps", "server", "dist", "bin.mjs");
        return { command, entryPath, executable, resources };
      },
      catch: () =>
        fail("Could not prove the executable and bundled backend of the prior Desktop app."),
    });
    const environment = yield* HostProcess.Environment;
    const version = yield* probeArtifact(
      input.runner,
      {
        command: proof.command,
        args: [proof.entryPath],
        entryPath: proof.entryPath,
        env: { ...environment, ELECTRON_RUN_AS_NODE: "1" },
      },
      undefined,
      1,
      async () =>
        (await serviceExecutableMatches(proof.command, proof.executable)) &&
        (await serviceExecutableMatches(proof.resources.path, proof.resources)),
      ledger,
    );
    if (input.recordedBuild !== undefined && version !== input.recordedBuild) {
      return yield* fail("The prior Desktop app does not match the recorded rollback version.");
    }
    return version;
  }

  const version =
    input.previousBuild ??
    input.recordedBuild ??
    (stopped.kind === "managed" ? stopped.rollbackVersion : undefined);
  if (version === undefined)
    return yield* fail("Pass the recorded --desktop-rollback path or --previous-build version.");
  if (input.recordedBuild !== undefined && version !== input.recordedBuild) {
    return yield* fail("The rollback version does not match the recorded operation.");
  }
  const probePinned = Effect.fn("SecretStoreRollback.probePinned")(function* (
    exact: string,
    version: 1 | 2,
  ) {
    const runtime = pinnedRuntimePaths(path, input.baseDir, exact, input.platform);
    const proof = yield* Effect.tryPromise({
      try: async () => {
        if (NodeFS.readFileSync(runtime.sentinelPath, "utf8").trim() !== exact)
          throw new Error("Missing runtime.");
        return inspectPinnedServiceExecutable(runtime);
      },
      catch: () => fail("The exact installed runtime is missing or incomplete."),
    });
    return yield* probeArtifact(
      input.runner,
      { ...pinnedRuntimeCommand(runtime), entryPath: runtime.entryPath },
      exact,
      version,
      () => serviceExecutableMatches(runtime.entryPath, proof),
      ledger,
    );
  });
  if (stopped.kind === "managed") yield* probePinned(stopped.activeVersion, 2);
  return yield* probePinned(version, 1);
}, Effect.scoped);
