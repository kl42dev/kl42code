import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** @public */
export const PiDurableSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
