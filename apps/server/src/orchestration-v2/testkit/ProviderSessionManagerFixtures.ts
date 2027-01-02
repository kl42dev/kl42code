import * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../../config.ts";
import type { ProviderSessionManagerV2Shape } from "../ProviderSessionManager.ts";

export const noExactWork = {
  captureExactWork: () => ({ prospective: false, eligible: [] }),
  prepareExactStop: () =>
    Effect.succeed({
      kind: "zero_send",
      outcome: { state: "unsupported", reason: "provider_unsupported" },
    }),
  openExactWorkInterest: () => undefined,
} satisfies Pick<
  ProviderSessionManagerV2Shape,
  "captureExactWork" | "prepareExactStop" | "openExactWorkInterest"
>;

/** What the turn services read a captain's own instructions from, with none written. */
export const layerNoCaptainInstructions = Layer.merge(
  FileSystem.layerNoop({}),
  Layer.succeed(ServerConfig.ServerConfig, {
    stateDir: "/no-captain-instructions",
  } as ServerConfig.ServerConfig["Service"]),
);
