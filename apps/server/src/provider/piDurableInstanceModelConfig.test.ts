import {
  ProviderDriverKind,
  SecretProviderId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts";
import { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { PI_DURABLE_DRIVER } from "@t3tools/provider-pi-durable/server";
import { PiDurableSettings } from "@t3tools/provider-pi-durable/settings";
import { resolvePiDurableInstanceModelConfig } from "./piDurableInstanceModelConfig.ts";
import { piDurableExecutionPolicy } from "./piDurableExecution.ts";

const decodeSettings = Schema.decodeUnknownSync(PiDurableSettings);

it.effect("resolves only the selected instance reference and rejects a revoked vault answer", () =>
  Effect.gen(function* () {
    const selected = { provider: SecretProviderId.make("synthetic"), reference: "selected" };
    const unrelated = { ...selected, reference: "unrelated" };
    const model = { vendor: "openai" } as const;
    const instance = {
      driver: PI_DURABLE_DRIVER,
      config: { enabled: true, model, credential: { environmentVariable: "SELECTED" } },
      environment: [
        { name: "UNRELATED", value: unrelated, sensitive: true },
        { name: "SELECTED", value: selected, sensitive: true },
      ],
    } satisfies ProviderInstanceConfig;
    const key = SecureRandom.uuidV4Unsafe();
    let current: string | undefined = key;
    let reads = 0;
    const resolver = SecretResolver.of({
      read: (references, options) =>
        Effect.sync(() => {
          reads++;
          assert.deepEqual(references, [selected]);
          assert.isTrue(options?.fresh);
          return [current];
        }),
      invalidate: () => Effect.void,
      label: () => Effect.succeed("Synthetic"),
    });
    const resolve = (config: ProviderInstanceConfig) =>
      resolvePiDurableInstanceModelConfig(config).pipe(
        Effect.provideService(SecretResolver, resolver),
      );

    assert.isTrue((yield* resolve(instance))?.apiKey === key);
    const folded = {
      ...instance,
      enabled: true,
      config: { model, credential: instance.config.credential, fullAccessOptIn: true },
    };
    assert.isTrue((yield* resolve(folded))?.apiKey === key);
    assert.isTrue(
      piDurableExecutionPolicy(folded, {
        cwd: "/fixture",
        runtimeMode: "full-access",
        interactionMode: "default",
      }).fullAccessOptIn,
    );
    assert.isTrue(
      (yield* resolve({ ...instance, driver: ProviderDriverKind.make("pi-durable") })) === null,
      "the alternate driver ID cannot resolve a Pi Durable credential",
    );
    current = undefined;
    assert.isNull(yield* resolve(instance));
    assert.isNull(yield* resolve({ ...instance, environment: [instance.environment[0]!] }));
    assert.isNull(yield* resolve({ ...instance, enabled: false }));
    assert.isNull(
      yield* resolve({
        ...instance,
        config: {
          ...instance.config,
          model: {
            vendor: "openai",
            endpoint: "http://127.0.0.1:9999/v1",
          },
        },
      }),
    );
    assert.equal(reads, 3);
    assert.deepEqual(decodeSettings({}), { enabled: false });
  }),
);
