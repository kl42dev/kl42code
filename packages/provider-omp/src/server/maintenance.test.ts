import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { resolvePackageManagedProviderMaintenance } from "@t3tools/provider-core/server/maintenanceResolver";
import { ompMaintenanceDefinition } from "./maintenance.ts";

it.effect.each([
  {
    resolved: "/home/test/.bun/bin/omp",
    real: "/home/test/.bun/bin/omp",
    args: ["update"],
    executable: "/home/test/.bun/bin/omp",
    updatePath: "/home/test/.bun/bin:/other/install/bin",
  },
  {
    resolved: "/opt/omp/omp",
    real: "/opt/omp/omp",
    args: ["update"],
    executable: "/opt/omp/omp",
    env: {},
    updatePath: "/opt/omp",
  },
  {
    resolved: "C:\\Tools\\omp.exe",
    real: "C:\\Tools\\omp.exe",
    args: ["update"],
    executable: "C:\\Tools\\omp.exe",
    platform: "win32" as const,
    env: { Path: "C:\\Other\\bin" },
    updatePath: "C:\\Tools;C:\\Other\\bin",
  },
  {
    resolved: "/home/test/bin/custom-omp",
    real: "/opt/omp/omp",
    args: ["update"],
    executable: "/home/test/bin/custom-omp",
    updatePath: "/opt/omp:/other/install/bin",
  },
  {
    resolved: "/home/test/bin/omp",
    real: "/opt/omp/18.18.3",
    args: ["update"],
    executable: "/home/test/bin/omp",
    updatePath: "/home/test/bin:/other/install/bin",
  },
  {
    resolved: "/usr/local/bin/omp",
    real: "/usr/local/lib/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js",
    args: [
      "install",
      "-g",
      "--prefix",
      "/usr/local",
      "--allow-scripts=@oh-my-pi/pi-coding-agent",
      "@oh-my-pi/pi-coding-agent@latest",
    ],
    executable: "npm",
  },
])("resolves the OMP install owner without launching an update: $resolved", (fixture) =>
  Effect.gen(function* () {
    const capabilities = yield* resolvePackageManagedProviderMaintenance(ompMaintenanceDefinition, {
      binaryPath: fixture.resolved,
      resolvedCommandPath: fixture.resolved,
      realCommandPath: fixture.real,
      env: fixture.env ?? { PATH: "/other/install/bin" },
      platform: fixture.platform ?? "darwin",
    });
    expect(capabilities.packageName).toBe("@oh-my-pi/pi-coding-agent");
    expect(capabilities.update?.executable).toBe(fixture.executable);
    expect(capabilities.update?.args).toEqual(fixture.args);
    if ("updatePath" in fixture) {
      expect(capabilities.update?.env?.PATH).toBe(fixture.updatePath);
    }
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.die("Resolver must not run an update")),
    ),
  ),
);
