// @effect-diagnostics nodeBuiltinImport:off - Test isolation helper checks canonical paths and builds sanitized child environments.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";

const CLEARED_MANAGER_AND_HOME_ENV_KEYS = [
  "T3CODE_HOME",
  "T3CODE_DEV_AUTH_TOKEN",
  "T3CODE_BOOTSTRAP_FD",
  "T3CODE_TRACE_FILE",
  "T3CODE_SERVICE_LAUNCHER_CONTEXT",
  "DBUS_SESSION_BUS_ADDRESS",
  "DBUS_SYSTEM_BUS_ADDRESS",
  "XDG_SESSION_ID",
  "XDG_SESSION_TYPE",
  "XDG_SEAT",
  "LAUNCH_JOB_LABEL",
  "XPC_SERVICE_NAME",
  "XPC_FLAGS",
  "SYSTEMD_EXEC_PID",
  "INVOCATION_ID",
] as const;

export interface IsolatedHomeFixture {
  readonly fixtureRoot: string;
  readonly baseDir: string;
  readonly stateDir: string;
  readonly homeDir: string;
  readonly xdgConfigHome: string;
  readonly xdgRuntimeDir: string;
  readonly tmpDir: string;
  readonly childEnv: (extra?: Readonly<Record<string, string | undefined>>) => NodeJS.ProcessEnv;
  readonly hostLayer: Layer.Layer<never>;
  readonly dispose: () => void;
}

const realUserHomeT3Dir = (): string => {
  const realHome = NodeOS.userInfo().homedir;
  const resolved = NodePath.resolve(realHome, ".t3");
  try {
    return NodeFS.realpathSync(resolved);
  } catch {
    return resolved;
  }
};

const isSameOrContainedPath = (parent: string, candidate: string): boolean => {
  const relative = NodePath.relative(parent, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
};

function assertIsolatedCanonicalBase(
  fixtureRoot: string,
  baseDir: string,
): {
  readonly canonicalRoot: string;
  readonly canonicalBase: string;
} {
  if (!NodePath.isAbsolute(fixtureRoot) || !NodePath.isAbsolute(baseDir)) {
    throw new Error(`Fixture paths must be absolute: root=${fixtureRoot}, baseDir=${baseDir}`);
  }
  const canonicalRoot = NodeFS.realpathSync(fixtureRoot);
  const canonicalBase = NodeFS.existsSync(baseDir)
    ? NodeFS.realpathSync(baseDir)
    : NodePath.resolve(canonicalRoot, NodePath.relative(fixtureRoot, baseDir));
  if (!isSameOrContainedPath(canonicalRoot, canonicalBase)) {
    throw new Error(`Base dir ${canonicalBase} escapes fixture root ${canonicalRoot}`);
  }
  const liveHomeT3 = realUserHomeT3Dir();
  if (
    isSameOrContainedPath(liveHomeT3, canonicalBase) ||
    isSameOrContainedPath(canonicalBase, liveHomeT3)
  ) {
    throw new Error(`Refusing test fixture touching live home ${liveHomeT3}: ${canonicalBase}`);
  }
  return { canonicalRoot, canonicalBase };
}

function createIsolatedHomeFixture(
  prefix: string,
  options?: { readonly createBaseDir?: boolean; readonly createStateDir?: boolean },
): IsolatedHomeFixture {
  const parentTmp = NodeFS.realpathSync(NodeOS.tmpdir());
  const rawRoot = NodeFS.mkdtempSync(NodePath.join(parentTmp, prefix));
  const fixtureRoot = NodeFS.realpathSync(rawRoot);
  const homeDir = NodePath.join(fixtureRoot, "home");
  const xdgConfigHome = NodePath.join(fixtureRoot, "xdg-config");
  const xdgRuntimeDir = NodePath.join(fixtureRoot, "xdg-runtime");
  const tmpDir = NodePath.join(fixtureRoot, "tmp");
  const baseDir = NodePath.join(fixtureRoot, "base");
  const stateDir = NodePath.join(baseDir, "userdata");

  NodeFS.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  NodeFS.mkdirSync(xdgConfigHome, { recursive: true, mode: 0o700 });
  NodeFS.mkdirSync(xdgRuntimeDir, { recursive: true, mode: 0o700 });
  NodeFS.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  if (options?.createBaseDir === true || options?.createStateDir === true) {
    NodeFS.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  }
  if (options?.createStateDir === true) {
    NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  }

  assertIsolatedCanonicalBase(fixtureRoot, baseDir);

  const baseEnv: Record<string, string> = {
    HOME: homeDir,
    T3CODE_HOME: baseDir,
    XDG_CONFIG_HOME: xdgConfigHome,
    XDG_RUNTIME_DIR: xdgRuntimeDir,
    TMPDIR: tmpDir,
  };

  const childEnv = (extra?: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of CLEARED_MANAGER_AND_HOME_ENV_KEYS) {
      delete env[key];
    }
    Object.assign(env, baseEnv);
    if (extra !== undefined) {
      for (const [key, value] of Object.entries(extra)) {
        if (value === undefined) {
          delete env[key];
        } else {
          env[key] = value;
        }
      }
    }
    return env;
  };

  const hostLayer = Layer.mergeAll(
    Layer.succeed(HostProcess.HomeDirectory, homeDir),
    Layer.succeed(HostProcess.Environment, baseEnv),
  );

  const dispose = () => {
    NodeFS.rmSync(fixtureRoot, { recursive: true, force: true });
  };

  return {
    fixtureRoot,
    baseDir,
    stateDir,
    homeDir,
    xdgConfigHome,
    xdgRuntimeDir,
    tmpDir,
    childEnv,
    hostLayer,
    dispose,
  };
}

export const acquireIsolatedHomeFixture = (
  prefix: string,
  options?: { readonly createBaseDir?: boolean; readonly createStateDir?: boolean },
) =>
  Effect.acquireRelease(
    Effect.sync(() => createIsolatedHomeFixture(prefix, options)),
    (fixture) => Effect.sync(() => fixture.dispose()),
  );

/** Build a pure `ServerConfig` for an isolated fixture without touching the filesystem. */
export const makeIsolatedServerConfig = Effect.fn("testkit.makeIsolatedServerConfig")(function* (
  fixture: Pick<IsolatedHomeFixture, "fixtureRoot" | "baseDir">,
  overrides?: Partial<ServerConfig.ServerConfig["Service"]>,
) {
  const derivedPaths = yield* ServerConfig.deriveServerPaths(fixture.baseDir, undefined, {
    baseDirIsExplicit: true,
  });
  return ServerConfig.ServerConfig.of({
    logLevel: "Error",
    traceMinLevel: "Info",
    traceTimingEnabled: false,
    traceBatchWindowMs: 200,
    traceMaxBytes: 1024,
    traceMaxFiles: 1,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpLogsUrl: undefined,
    otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
    otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
    otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
    otelEnvironment: OtelEnvironment.none,
    cwd: fixture.fixtureRoot,
    baseDir: fixture.baseDir,
    ...derivedPaths,
    mode: "web",
    autoBootstrapProjectFromCwd: false,
    logWebSocketEvents: false,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
    port: 0,
    host: "127.0.0.1",
    desktopBootstrapToken: undefined,
    desktopTelemetryFd: undefined,
    desktopTelemetryControlFd: undefined,
    desktopBrowserFd: undefined,
    desktopBrowserControlFd: undefined,
    resourceMonitorPath: undefined,
    staticDir: undefined,
    devUrl: undefined,
    devAllowedOrigins: [],
    noBrowser: true,
    startupPresentation: "headless",
    ...overrides,
  });
});
