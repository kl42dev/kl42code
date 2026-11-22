import { ProviderDriverKind } from "@t3tools/contracts";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenance";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { supportsOmpFormBridge } from "./mcpInjection.ts";
import { WS_OMP_RUNTIME_SOURCE } from "./wsOmpRuntimeSource.ts";

export function compareWsOmpVersions(current: string, latest: string): number {
  if (!current.includes("-ws.") && latest.includes("-ws.")) return -1;
  return compareSemverVersions(current, latest);
}

export const resolveWsOmpMaintenance = Effect.fn("resolveWsOmpMaintenance")(function* (input: {
  readonly baseDir: string;
  readonly binaryPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly withRuntimeChange: NonNullable<
    NonNullable<ProviderMaintenanceCapabilities["update"]>["withRuntimeChange"]
  >;
}) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = path.join(input.baseDir, "runtime", "ws-omp");
  const channelMajor = supportsOmpFormBridge ? "19" : "18";
  const installed = path.join(root, supportsOmpFormBridge ? "omp-bridge" : "omp");
  const runtimeArgs = [
    "-c",
    WS_OMP_RUNTIME_SOURCE,
    "--ws-root",
    root,
    "--ws-channel",
    channelMajor,
  ];
  let python: string | null = null;
  if (platform !== "win32") {
    for (const candidate of [
      ...(platform === "darwin"
        ? [
            "/opt/homebrew/bin/python3.14",
            "/opt/homebrew/bin/python3.13",
            "/opt/homebrew/bin/python3.12",
          ]
        : []),
      "python3.14",
      "python3.13",
      "python3.12",
      "python3",
    ]) {
      python = yield* resolveCommandPath(candidate, { env: input.env }).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (python) {
        const candidatePython = python;
        const usable = yield* Effect.gen(function* () {
          const child = yield* spawner.spawn(
            ChildProcess.make(
              candidatePython,
              ["-c", "import sys; sys.exit(0 if sys.version_info >= (3,12) else 1)"],
              { env: input.env, extendEnv: true },
            ),
          );
          return Number(yield* child.exitCode) === 0;
        }).pipe(
          Effect.scoped,
          Effect.timeoutOption("2 seconds"),
          Effect.map((result) => Option.getOrElse(result, () => false)),
          Effect.orElseSucceed(() => false),
        );
        if (usable) break;
        python = null;
      }
    }
  }
  const executable = python;
  const lookupLatestVersion =
    executable === null
      ? Effect.succeed(null)
      : Effect.gen(function* () {
          const child = yield* spawner.spawn(
            ChildProcess.make(executable, [...runtimeArgs, "check"], {
              env: input.env,
              extendEnv: true,
            }),
          );
          const [stdout, code] = yield* Effect.all(
            [
              collectUint8StreamText({ stream: child.stdout, maxBytes: 256 }),
              child.exitCode,
              Stream.runDrain(child.stderr),
            ],
            { concurrency: "unbounded" },
          );
          const value = stdout.text.trim();
          return Number(code) === 0 &&
            !stdout.truncated &&
            /^\d+\.\d+\.\d+-ws\.\d+\.\d+$/.test(value)
            ? value
            : null;
        }).pipe(
          Effect.scoped,
          Effect.timeoutOption("15 seconds"),
          Effect.map(Option.getOrNull),
          Effect.orElseSucceed(() => null),
        );
  return {
    provider: ProviderDriverKind.make("omp"),
    packageName: null,
    latestVersion: null,
    lookupLatestVersion,
    latestVersionCacheKey: `ws-omp-private:${channelMajor}:${root}`,
    compareVersions: compareWsOmpVersions,
    installPath: installed,
    update:
      python === null
        ? null
        : {
            command: "Install/update private WS OMP",
            executable: python,
            args: [...runtimeArgs, "update"],
            lockKey: "ws-omp:" + root,
            env: input.env,
            ...(input.binaryPath !== installed
              ? {
                  binaryPathAfterUpdate: { expected: input.binaryPath, fallback: "omp", installed },
                  withRuntimeChange: input.withRuntimeChange,
                }
              : {}),
          },
    ...(python === null
      ? { manualCommand: "Install Python 3.12+ and authenticated GitHub CLI, then refresh." }
      : {}),
  } satisfies ProviderMaintenanceCapabilities;
});
