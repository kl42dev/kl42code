import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { deriveServerPaths, ensureServerDirectories } from "./config.ts";

it.effect("sweeps orphaned OMP context policy overlay directories on server startup", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const derivedPaths = yield* deriveServerPaths(baseDir, undefined);
    yield* fs.makeDirectory(derivedPaths.providerStatusCacheDir, { recursive: true });

    const orphanedDir = path.join(derivedPaths.providerStatusCacheDir, "omp-policy-crashed");
    yield* fs.makeDirectory(orphanedDir, { recursive: true });
    yield* fs.writeFileString(
      path.join(orphanedDir, "owner.json"),
      JSON.stringify({
        version: 1,
        kind: "omp-context-policy-overlay",
        entryName: "omp-policy-crashed",
        ownerPid: 999_999_999,
        ownerInstanceId: "crashed-server",
        childPid: null,
      }),
    );
    yield* fs.writeFileString(
      path.join(orphanedDir, "config.yml"),
      '{"compaction":{"thresholdTokens":40000,"modelThresholdsEnabled":false}}',
      { mode: 0o400 },
    );

    const unrelated = path.join(derivedPaths.providerStatusCacheDir, "omp-t3-mcp.mjs");
    yield* fs.writeFileString(unrelated, "export {};\n");

    const externalTarget = yield* fs.makeTempDirectoryScoped();
    const externalFile = path.join(externalTarget, "keep.txt");
    yield* fs.writeFileString(externalFile, "keep");
    const symlinked = path.join(derivedPaths.providerStatusCacheDir, "omp-policy-symlink");
    yield* fs.symlink(externalTarget, symlinked);

    yield* ensureServerDirectories(derivedPaths);

    expect(yield* fs.exists(orphanedDir)).toBe(false);
    expect(yield* fs.exists(unrelated)).toBe(true);
    expect(yield* fs.exists(externalFile)).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
