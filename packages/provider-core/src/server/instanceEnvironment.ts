import type { ProviderInstanceEnvironment } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { expandHomePath, expandHomeVariable } from "./pathExpansion.ts";

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  if (!environment || environment.length === 0) {
    return baseEnv;
  }

  const home = yield* HostProcess.HomeDirectory;
  const windows = (yield* HostProcess.Platform) === "win32";
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  for (const variable of environment) {
    // An unresolved secret reference carries no value; the registry resolves it for the provider.
    if (typeof variable.value !== "string") continue;
    // Windows reads names without regard to case, and a child gets the first spelling in sort
    // order. Upper case sorts first, so the configured value wins even where a spawn merges the
    // parent environment back in.
    const name = windows ? variable.name.toUpperCase() : variable.name;
    if (windows) {
      for (const inherited of Object.keys(next)) {
        if (inherited.toUpperCase() === name) delete next[inherited];
      }
    }
    next[name] = expandHomeVariable(name, variable.value, home);
  }
  return next;
});

export const withProviderAgentDirectory = Effect.fn("withProviderAgentDirectory")(function* (
  environment: NodeJS.ProcessEnv,
  agentDirectory: string | undefined,
) {
  const folder = agentDirectory?.trim();
  if (!folder) return environment;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  return yield* mergeProviderInstanceEnvironment(
    [
      {
        name: "PI_CODING_AGENT_DIR",
        value: path.resolve(expandHomePath(folder, home)),
        sensitive: false,
      },
    ],
    environment,
  );
});
