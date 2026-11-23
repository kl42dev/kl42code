import { ProviderInstanceEnvironmentVariableName, SecretReference } from "@t3tools/contracts";
import { PiDurableModelConfig } from "@t3tools/contracts/piDurableHost";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const PiDurableSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  fullAccessOptIn: Schema.optionalKey(Schema.Boolean),
  model: Schema.optionalKey(PiDurableModelConfig),
  credential: Schema.optionalKey(
    Schema.Union([
      SecretReference,
      Schema.Struct({ environmentVariable: ProviderInstanceEnvironmentVariableName }),
    ]),
  ).annotateKey({ settingsSecret: true, settingsSecretReference: true }),
});
export type PiDurableSettings = typeof PiDurableSettings.Type;
