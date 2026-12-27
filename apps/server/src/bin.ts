// @effect-diagnostics nodeBuiltinImport:off -- The service launcher starts before the CLI runtime.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeSea from "node:sea";
import * as NodeURL from "node:url";

import { applyBrandEnvironment } from "@t3tools/shared/brand";

import { SERVICE_PROBE_MAX_BYTES } from "./cloud/serviceArtifactProbe.ts";
import { SERVICE_LAUNCHER_CONTEXT_ENV } from "./cloud/serviceProtocol.ts";
import { isEntrypoint } from "./entrypoint.ts";

async function redirectLauncherCli(): Promise<boolean> {
  if (!NodeSea.isSea()) return false;
  const { resolveLauncherCliRuntime } = await import("./serviceLauncher.ts");
  let runtime: string | undefined;
  try {
    runtime = await resolveLauncherCliRuntime(process.execPath);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
    return true;
  }
  if (runtime !== undefined) {
    process.execve!(runtime, [runtime, ...process.argv.slice(2)], process.env);
  }
  return false;
}

// Loads the CLI outside the launcher's module graph. Packaged builds embed it as a raw asset.
async function loadCliMain(): Promise<typeof import("./binMain.ts")> {
  if (!NodeSea.isSea()) return import("./binMain.ts");

  // Keep the executable's module URL so the CLI finds the web client and native packages beside it.
  const require = NodeModule.createRequire(import.meta.url);
  // require() resolves links in the executable path, such as a Windows junction.
  const cliUrl = NodeURL.pathToFileURL(require.resolve(process.execPath)).href;
  const hook = NodeModule.registerHooks({
    load(url, context, next) {
      if (url !== cliUrl) return next(url, context);
      return {
        format: "module",
        source: new Uint8Array(NodeSea.getRawAsset("binMain.mjs")),
        shortCircuit: true,
      };
    },
  });
  try {
    return require(process.execPath) as typeof import("./binMain.ts");
  } finally {
    hook.deregister();
  }
}

function ignoreOutputError(): void {}

if (
  isEntrypoint({
    moduleUrl: import.meta.url,
    entryPath: process.argv[1],
    runtimeMain: import.meta.main,
  })
) {
  // Logs go to stdout and stderr, which may be a closed desktop launcher pipe or a log file on
  // a full disk. Node emits a failed write as an unhandled stream error that crashes the process
  // and skips shutdown, so drop the line instead.
  process.stdout.on("error", ignoreOutputError);
  process.stderr.on("error", ignoreOutputError);

  // Installed units pass their home only as T3CODE_HOME, and older launchers pass it to this child.
  applyBrandEnvironment(process.env, {
    managedHome:
      process.argv[2] === "__service-launcher" ||
      process.env[SERVICE_LAUNCHER_CONTEXT_ENV] !== undefined,
  });
  await runEntry(process.argv.slice(2));
}

async function runEntry(args: ReadonlyArray<string>): Promise<void> {
  if (
    args.length === 2 &&
    args[0] === "__service-launcher" &&
    args[1] === "--secret-store-capabilities"
  ) {
    const executablePath = NodeSea.isSea()
      ? NodeFS.realpathSync(process.execPath)
      : NodeFS.realpathSync(process.argv[1]!);
    const reply = `${JSON.stringify({ secretStoreGuard: 2, executablePath })}\n`;
    if (Buffer.byteLength(reply) > SERVICE_PROBE_MAX_BYTES) {
      process.exitCode = 1;
      return;
    }
    process.stdout.write(reply);
    return;
  }
  // The launcher owns shutdown until its child exits, so it bypasses the Effect CLI runtime.
  if (args[0] === "__service-launcher") {
    const launcher = await import("./cli/serviceLauncher.ts");
    const options = launcher.parseServiceLauncherArgs(args.slice(1));
    if (options !== undefined) {
      await launcher.runServiceLauncherCli(options);
      return;
    }
  }
  if (
    args.length === 3 &&
    args[0] === "secrets-store" &&
    args[1] === "capabilities" &&
    args[2] === "--json"
  ) {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- The SEA bootstrap runs before the Effect runtime.
    const host = { platform: process.platform, architecture: process.arch };
    const sealedStoreSupported =
      (host.platform === "darwin" || host.platform === "linux") &&
      (host.architecture === "arm64" || host.architecture === "x64");
    const secretStoreReadVersions = sealedStoreSupported ? [1, 2] : [1];
    process.stdout.write(`${JSON.stringify({ secretStoreReadVersions })}\n`);
    return;
  }
  if (await redirectLauncherCli()) return;
  const cli = await loadCliMain();
  await cli.runCliCommand();
}
