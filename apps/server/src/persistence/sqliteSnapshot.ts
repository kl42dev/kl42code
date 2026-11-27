// @effect-diagnostics nodeBuiltinImport:off -- VACUUM INTO runs in a native SQLite worker.
import * as NodeWorkerThreads from "node:worker_threads";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

class SqliteSnapshotError extends Schema.TaggedError<
  SqliteSnapshotError,
  { readonly brand: unique symbol }
>()("SqliteSnapshotError", { cause: Schema.Defect() }) {
  override get message() {
    return "Could not take a consistent SQLite snapshot.";
  }
}

// VACUUM INTO sees one committed read snapshot, including WAL pages, and compacts the copy.
const snapshotWorkerSource = `
const { workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const database = new DatabaseSync(workerData.sourcePath, { readOnly: true });
try {
  database.exec("PRAGMA busy_timeout = 5000");
  if (workerData.incrementalAutoVacuum) database.exec("PRAGMA auto_vacuum = INCREMENTAL");
  database.prepare("VACUUM INTO ?").run(workerData.snapshotPath);
} finally {
  database.close();
}
`;

export const snapshotSqlite = Effect.fn("snapshotSqlite")(function* (
  sourcePath: string,
  snapshotPath: string,
  options?: { readonly incrementalAutoVacuum: boolean },
) {
  return yield* Effect.callback<void, SqliteSnapshotError>((resume) => {
    const fail = (cause: unknown) => resume(Effect.fail(new SqliteSnapshotError({ cause })));
    const worker = new NodeWorkerThreads.Worker(snapshotWorkerSource, {
      eval: true,
      workerData: {
        sourcePath,
        snapshotPath,
        incrementalAutoVacuum: options?.incrementalAutoVacuum,
      },
    });
    worker.once("error", fail);
    worker.once("exit", (code) =>
      code === 0 ? resume(Effect.void) : fail(new Error(`Snapshot worker exited with ${code}`)),
    );
    // Wait for interruption to close the writer before the caller removes its staging directory.
    return Effect.promise(() => worker.terminate());
  });
});
