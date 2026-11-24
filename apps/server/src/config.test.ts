import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  materializeOmpContextPolicy,
  ompContextPolicyOverlayDir,
} from "@t3tools/provider-omp/server/mcpInjection";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  deriveServerPaths,
  ensureServerDirectories,
  recoverOwnedOmpContextPolicyOverlays,
} from "./config.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as ServerOwnership from "./serverOwnership.ts";

const ownershipLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
);

const writeOverlayFixture = Effect.fn("test.writeOverlayFixture")(function* (input: {
  readonly root: string;
  readonly entryName: string;
  readonly ownerPid: number;
  readonly ownerInstanceId: string;
  readonly childPid: number | null;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(input.root, input.entryName);
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* fs.writeFileString(
    path.join(dir, "owner.json"),
    JSON.stringify({
      version: 1,
      kind: "omp-context-policy-overlay",
      entryName: input.entryName,
      ownerPid: input.ownerPid,
      ownerInstanceId: input.ownerInstanceId,
      childPid: input.childPid,
    }),
  );
  yield* fs.writeFileString(
    path.join(dir, "config.yml"),
    '{"compaction":{"thresholdTokens":40000,"modelThresholdsEnabled":false}}',
    { mode: 0o400 },
  );
  return dir;
});

it.effect("does not sweep OMP policy overlays during directory setup before ownership", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const derivedPaths = yield* deriveServerPaths(baseDir, undefined);
    const overlayRoot = ompContextPolicyOverlayDir(derivedPaths.stateDir);
    yield* fs.makeDirectory(derivedPaths.providerStatusCacheDir, { recursive: true });

    const liveOverlay = yield* materializeOmpContextPolicy(overlayRoot, {
      thresholdTokens: 40_000,
    });
    const abandonedInCache = yield* writeOverlayFixture({
      root: derivedPaths.providerStatusCacheDir,
      entryName: "omp-policy-crashed-cache",
      ownerPid: 999_999_999,
      ownerInstanceId: "crashed-server",
      childPid: null,
    });
    const abandonedInState = yield* writeOverlayFixture({
      root: overlayRoot,
      entryName: "omp-policy-crashed-state",
      ownerPid: 999_999_999,
      ownerInstanceId: "crashed-server",
      childPid: null,
    });

    // Ordinary CLI commands and competing `t3 serve` runs reach ensureServerDirectories without owning the home.
    yield* ensureServerDirectories(derivedPaths);

    expect(yield* fs.exists(liveOverlay.overlayPath)).toBe(true);
    expect(yield* fs.exists(abandonedInCache)).toBe(true);
    expect(yield* fs.exists(abandonedInState)).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "recovers abandoned OMP policy overlays after ownership while preserving live owners, surviving OMP children, and sibling state dirs",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const userdata = yield* deriveServerPaths(baseDir, undefined);
      const dev = yield* deriveServerPaths(baseDir, new URL("http://localhost:5173"));
      yield* ensureServerDirectories(userdata);
      yield* ensureServerDirectories(dev);

      const userdataOverlays = ompContextPolicyOverlayDir(userdata.stateDir);
      const devOverlays = ompContextPolicyOverlayDir(dev.stateDir);

      const liveServerPid = 700_001;
      const deadPredecessorPid = 700_002;
      const deadChildPid = 700_003;
      const survivingChildPid = 700_004;
      const livePids = new Set<number>([process.pid, liveServerPid, survivingChildPid]);
      const isPidAlive = (pid: number) => livePids.has(pid);

      // Live owner created via the real materializer (open scope in current process).
      const liveScoped = yield* materializeOmpContextPolicy(userdataOverlays, {
        thresholdTokens: 40_000,
      });
      // Clean restart: predecessor server died and had no surviving OMP child.
      const cleanRestartOrphan = yield* writeOverlayFixture({
        root: userdataOverlays,
        entryName: "omp-policy-clean-restart",
        ownerPid: deadPredecessorPid,
        ownerInstanceId: "predecessor-server-1",
        childPid: deadChildPid,
      });
      // Predecessor server crashed, but its detached OMP child is still running.
      const survivingChildOverlay = yield* writeOverlayFixture({
        root: userdataOverlays,
        entryName: "omp-policy-surviving-child",
        ownerPid: deadPredecessorPid,
        ownerInstanceId: "predecessor-server-2",
        childPid: survivingChildPid,
      });
      // Sibling `dev` state directory under the same baseDir must remain isolated.
      const siblingDevOrphan = yield* writeOverlayFixture({
        root: devOverlays,
        entryName: "omp-policy-dev-orphan",
        ownerPid: deadPredecessorPid,
        ownerInstanceId: "predecessor-dev",
        childPid: null,
      });

      const ownership = yield* ServerOwnership.acquireServerOwnership(
        userdata.serverRuntimeStatePath,
      );
      const competing = yield* ServerOwnership.acquireServerOwnership(
        userdata.serverRuntimeStatePath,
      ).pipe(Effect.result);
      expect(competing._tag).toBe("Failure");

      const firstPass = yield* recoverOwnedOmpContextPolicyOverlays(userdata.stateDir, {
        currentOwnerInstanceId: ownership.ownerId,
        isPidAlive,
      });
      expect(firstPass.deleted).toBe(1);
      expect(yield* fs.exists(cleanRestartOrphan)).toBe(false);
      expect(yield* fs.exists(liveScoped.overlayPath)).toBe(true);
      expect(yield* fs.exists(survivingChildOverlay)).toBe(true);
      expect(yield* fs.exists(siblingDevOrphan)).toBe(true);

      // Once the surviving OMP child exits, a subsequent recovery removes its abandoned overlay.
      livePids.delete(survivingChildPid);
      const secondPass = yield* recoverOwnedOmpContextPolicyOverlays(userdata.stateDir, {
        currentOwnerInstanceId: ownership.ownerId,
        isPidAlive,
      });
      expect(secondPass.deleted).toBe(1);
      expect(yield* fs.exists(survivingChildOverlay)).toBe(false);
      expect(yield* fs.exists(liveScoped.overlayPath)).toBe(true);
      expect(yield* fs.exists(siblingDevOrphan)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(ownershipLayer)),
);
