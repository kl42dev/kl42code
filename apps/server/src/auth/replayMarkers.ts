import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import { CLOUD_REPLAY_MARKER_PREFIXES } from "../cloud/CloudLink.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import { forkParked } from "../serverActivation.ts";
import { DPOP_REPLAY_MARKER_PREFIX } from "./dpop.ts";

const REPLAY_MARKER_PREFIXES = [DPOP_REPLAY_MARKER_PREFIX, ...CLOUD_REPLAY_MARKER_PREFIXES];

/**
 * A marker only matters while its proof can pass the time check (about 10 minutes
 * for DPoP, 7 for cloud proofs). After that, the time check rejects a replay by
 * itself.
 */
export const REPLAY_MARKER_MAX_AGE = Duration.days(1);

/** Prunes only <marker prefix>*.bin, excluding other secrets and temporary files. */
export const pruneExpiredReplayMarkers = Effect.fn("replayMarkers.pruneExpired")(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const { listRecords, removeObserved } = store;
  if (listRecords === undefined || removeObserved === undefined) return;
  const cutoff = (yield* Clock.currentTimeMillis) - Duration.toMillis(REPLAY_MARKER_MAX_AGE);
  const markers = (yield* listRecords()).filter((record) =>
    REPLAY_MARKER_PREFIXES.some((prefix) => record.name.startsWith(prefix)),
  );
  const [removed, failures] = yield* Effect.partition(markers, (record) =>
    record.modifiedAtMs < cutoff ? removeObserved(record) : Effect.succeed(false),
  );
  yield* Effect.annotateCurrentSpan({
    "replay_markers.matched": markers.length,
    "replay_markers.removed": removed.filter(Boolean).length,
    "replay_markers.failed": failures.length,
  });
  if (failures.length > 0) {
    yield* Effect.logWarning("Failed to prune some replay markers", {
      failed: failures.length,
      cause: failures[0],
    });
  }
});

export const layer = Layer.effectDiscard(
  forkParked(
    pruneExpiredReplayMarkers().pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to prune expired replay markers", { cause }),
      ),
      Effect.repeat(Schedule.spaced(Duration.hours(1))),
    ),
  ),
);
