import * as Effect from "effect/Effect";

import * as Settings from "../serverSettings.ts";

export const sweep = Effect.gen(function* () {
  const serverSettings = yield* Settings.ServerSettingsService;
  yield* serverSettings.sweepDeletedProjectSettingsOverrides();
}).pipe(
  Effect.asVoid,
  Effect.catchCause((cause) =>
    Effect.logWarning("Failed to sweep orphaned project settings overrides.", cause),
  ),
);
