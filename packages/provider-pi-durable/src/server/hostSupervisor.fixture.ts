// @effect-diagnostics nodeBuiltinImport:off -- the fixture waits for a file barrier in its disposable T3 home.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { serveHost } from "../host/main.ts";
import { isHostError, V1_OFFER } from "../protocol/management.ts";
import { makeHostSupervisor, type HostLaunchInput } from "./hostSupervisor.ts";

const [role, raw, variant] = process.argv.slice(2);
const config: HostLaunchInput = JSON.parse(raw ?? "");
if (role === "launcher") {
  const supervisor = makeHostSupervisor(config.paths, config.instanceId);
  const controller = await supervisor.startOrAttach(
    { enabled: true, runtime: config.runtime },
    () => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        [NodeURL.fileURLToPath(import.meta.url), "host", JSON.stringify(config)],
        { detached: true, env: {}, stdio: ["ignore", "inherit", "ignore"] },
      );
      const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => {
          child.once("exit", (code, signal) => resolve({ code, signal }));
          child.once("error", () => resolve({ code: null, signal: null }));
        },
      );
      const pid = child.pid;
      if (pid === undefined) throw new Error("Host fixture failed to spawn");
      process.stdout.write(`${pid}\n`);
      child.unref();
      return Promise.resolve({ pid, exit });
    },
  );
  process.stdout.write(`${controller?.epoch}\n`);
} else {
  try {
    const host = await serveHost(config, {
      ...(variant === "data-2"
        ? { offer: { ...V1_OFFER, data: [{ major: 2, minor: 0, features: [] }] } }
        : {}),
      ...(variant === "busy"
        ? {
            work: {
              counts: () => ({ active: 1, background: 1, parked: 1 }),
              subscribe: () => () => undefined,
              async interruptAndClose() {
                const barrier = NodePath.join(config.paths.baseDir, "finish-drain");
                NodeFS.writeFileSync(NodePath.join(config.paths.baseDir, "interrupted"), "", {
                  mode: 0o600,
                });
                await new Promise<void>((resolve, reject) => {
                  const check = () => {
                    if (NodeFS.existsSync(barrier)) {
                      watcher.close();
                      resolve();
                    }
                  };
                  const watcher = NodeFS.watch(config.paths.baseDir, check);
                  watcher.on("error", (error) => {
                    watcher.close();
                    reject(error);
                  });
                  check();
                });
              },
            },
          }
        : {}),
    });
    process.once("SIGTERM", host.stop);
    await host.finished;
  } catch (cause) {
    process.exitCode = isHostError(cause) && cause.code === "starting-or-busy" ? 75 : 1;
  }
}
