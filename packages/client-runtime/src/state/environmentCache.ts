import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";

/**
 * The cache store for one reader of the supervised environment. Readers save while they shut down,
 * so a save from before the cache was cleared must not bring the cleared data back.
 */
export const environmentCache = Effect.gen(function* () {
  const cache = yield* Persistence.EnvironmentCacheStore;
  const { cacheEpoch: epoch } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  if (epoch === undefined) return cache;
  const startedAt = epoch.current;
  const save = Effect.fnUntraced(function* <E>(
    environmentId: EnvironmentId,
    write: Effect.Effect<void, E>,
  ) {
    if (epoch.current !== startedAt) return;
    yield* write;
    if (epoch.current !== startedAt) yield* cache.clear(environmentId);
  });
  const guarded: Persistence.EnvironmentCacheStore["Service"] = {
    ...cache,
    saveShell: (...args) => save(args[0], cache.saveShell(...args)),
    saveThread: (...args) => save(args[0], cache.saveThread(...args)),
    saveServerConfig: (...args) => save(args[0], cache.saveServerConfig(...args)),
    saveVcsRefs: (...args) => save(args[0], cache.saveVcsRefs(...args)),
  };
  return guarded;
});
