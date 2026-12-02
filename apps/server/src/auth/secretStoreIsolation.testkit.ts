// @effect-diagnostics nodeBuiltinImport:off - Test isolation helper checks canonical paths and builds sanitized child environments.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { SERVICE_LAUNCHER_CONTEXT_ENV, SERVICE_UNIT_ENV } from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";

const CLEARED_MANAGER_AND_HOME_ENV_KEYS = [
  "T3CODE_HOME",
  "T3CODE_DEV_AUTH_TOKEN",
  "T3CODE_BOOTSTRAP_FD",
  "T3CODE_TRACE_FILE",
  SERVICE_UNIT_ENV,
  SERVICE_LAUNCHER_CONTEXT_ENV,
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

const ISOLATED_PATH_ENV_KEYS = [
  "HOME",
  "T3CODE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
  "TMPDIR",
] as const;

const FORBIDDEN_CHILD_OVERRIDE_KEYS = [
  SERVICE_UNIT_ENV,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  "T3CODE_SERVICE_LAUNCHER_CONTEXT",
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

const isSameOrContainedPath = (parent: string, candidate: string): boolean => {
  const relative = NodePath.relative(parent, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
};

const canonicalizeExistingAncestor = (targetPath: string): string => {
  const absolute = NodePath.resolve(targetPath);
  const missingTail: Array<string> = [];
  let current = absolute;
  while (true) {
    try {
      const canonicalAncestor = NodeFS.realpathSync(current);
      return missingTail.length === 0
        ? canonicalAncestor
        : NodePath.join(canonicalAncestor, ...missingTail.toReversed());
    } catch (cause) {
      const code =
        cause instanceof Error && "code" in cause && typeof cause.code === "string"
          ? cause.code
          : undefined;
      const parent = NodePath.dirname(current);
      if (code !== "ENOENT" || parent === current) {
        throw cause;
      }
      missingTail.push(NodePath.basename(current));
      current = parent;
    }
  }
};

const realUserHomeT3Dir = (): string =>
  canonicalizeExistingAncestor(NodePath.resolve(NodeOS.userInfo().homedir, ".t3"));

const assertDisposableCanonicalPath = (targetPath: string, label: string): string => {
  if (!NodePath.isAbsolute(targetPath)) {
    throw new Error(`Disposable ${label} path must be absolute: ${targetPath}`);
  }
  const canonical = canonicalizeExistingAncestor(targetPath);
  const liveHomeT3 = realUserHomeT3Dir();
  if (
    isSameOrContainedPath(liveHomeT3, canonical) ||
    isSameOrContainedPath(canonical, liveHomeT3)
  ) {
    throw new Error(
      `Refusing test fixture ${label} touching live home ${liveHomeT3}: ${canonical}`,
    );
  }
  return canonical;
};

function assertIsolatedCanonicalPath(
  fixtureRoot: string,
  candidatePath: string,
  label = "baseDir",
): {
  readonly canonicalRoot: string;
  readonly canonicalCandidate: string;
} {
  const canonicalRoot = assertDisposableCanonicalPath(fixtureRoot, "fixtureRoot");
  const canonicalCandidate = assertDisposableCanonicalPath(candidatePath, label);
  if (!isSameOrContainedPath(canonicalRoot, canonicalCandidate)) {
    throw new Error(`${label} ${canonicalCandidate} escapes fixture root ${canonicalRoot}`);
  }
  return { canonicalRoot, canonicalCandidate };
}

export function buildSanitizedChildEnv(input: {
  readonly fixtureRoot: string;
  readonly baseDir?: string;
  readonly homeDir?: string;
  readonly xdgConfigHome?: string;
  readonly xdgRuntimeDir?: string;
  readonly tmpDir?: string;
  readonly extra?: Readonly<Record<string, string | undefined>>;
}): NodeJS.ProcessEnv {
  const canonicalRoot = assertDisposableCanonicalPath(input.fixtureRoot, "fixtureRoot");
  const isolatedDefaults: Record<string, string> = {
    HOME: input.homeDir ?? NodePath.join(canonicalRoot, "home"),
    T3CODE_HOME: input.baseDir ?? NodePath.join(canonicalRoot, "base"),
    XDG_CONFIG_HOME: input.xdgConfigHome ?? NodePath.join(canonicalRoot, "xdg-config"),
    XDG_RUNTIME_DIR: input.xdgRuntimeDir ?? NodePath.join(canonicalRoot, "xdg-runtime"),
    TMPDIR: input.tmpDir ?? NodePath.join(canonicalRoot, "tmp"),
  };
  for (const [key, value] of Object.entries(isolatedDefaults)) {
    assertIsolatedCanonicalPath(canonicalRoot, value, `env.${key}`);
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of CLEARED_MANAGER_AND_HOME_ENV_KEYS) {
    delete env[key];
  }
  Object.assign(env, isolatedDefaults);

  if (input.extra !== undefined) {
    for (const [key, value] of Object.entries(input.extra)) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
  }

  for (const key of FORBIDDEN_CHILD_OVERRIDE_KEYS) {
    if (env[key] !== undefined && env[key].trim() !== "") {
      throw new Error(`Refusing unisolated service environment override ${key}=${env[key]}`);
    }
  }
  for (const key of ISOLATED_PATH_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) {
      assertIsolatedCanonicalPath(canonicalRoot, value, `env.${key}`);
    }
  }

  return env;
}

function createIsolatedHomeFixture(
  prefix: string,
  options?: { readonly createBaseDir?: boolean; readonly createStateDir?: boolean },
): IsolatedHomeFixture {
  if (
    prefix.length === 0 ||
    prefix.includes("/") ||
    prefix.includes("\\") ||
    prefix.includes("..")
  ) {
    throw new Error(`Invalid fixture prefix: ${prefix}`);
  }
  const parentTmp = assertDisposableCanonicalPath(NodeOS.tmpdir(), "TMPDIR");
  const rawRoot = NodeFS.mkdtempSync(NodePath.join(parentTmp, prefix));
  const fixtureRoot = assertDisposableCanonicalPath(rawRoot, "fixtureRoot");
  const homeDir = NodePath.join(fixtureRoot, "home");
  const xdgConfigHome = NodePath.join(fixtureRoot, "xdg-config");
  const xdgRuntimeDir = NodePath.join(fixtureRoot, "xdg-runtime");
  const tmpDir = NodePath.join(fixtureRoot, "tmp");
  const baseDir = NodePath.join(fixtureRoot, "base");
  const stateDir = NodePath.join(baseDir, "userdata");

  assertIsolatedCanonicalPath(fixtureRoot, baseDir, "baseDir");
  assertIsolatedCanonicalPath(fixtureRoot, stateDir, "stateDir");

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

  const baseEnv: Record<string, string> = {
    HOME: homeDir,
    T3CODE_HOME: baseDir,
    XDG_CONFIG_HOME: xdgConfigHome,
    XDG_RUNTIME_DIR: xdgRuntimeDir,
    TMPDIR: tmpDir,
  };

  const childEnv = (extra?: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv =>
    buildSanitizedChildEnv({
      fixtureRoot,
      baseDir,
      homeDir,
      xdgConfigHome,
      xdgRuntimeDir,
      tmpDir,
      ...(extra === undefined ? {} : { extra }),
    });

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

const CONFIG_PATH_OVERRIDE_KEYS = [
  "cwd",
  "baseDir",
  "stateDir",
  "dbPath",
  "secretsDir",
  "serverRuntimeStatePath",
  "logsDir",
  "settingsPath",
] as const;

/** Build a pure `ServerConfig` for an isolated fixture without touching the filesystem. */
export const makeIsolatedServerConfig = Effect.fn("testkit.makeIsolatedServerConfig")(function* (
  fixture: Pick<IsolatedHomeFixture, "fixtureRoot" | "baseDir">,
  overrides?: Partial<ServerConfig.ServerConfig["Service"]>,
) {
  assertIsolatedCanonicalPath(fixture.fixtureRoot, fixture.baseDir, "baseDir");
  if (overrides !== undefined) {
    for (const key of CONFIG_PATH_OVERRIDE_KEYS) {
      const value = overrides[key];
      if (typeof value === "string") {
        assertIsolatedCanonicalPath(fixture.fixtureRoot, value, `overrides.${key}`);
      }
    }
  }
  const effectiveBaseDir = overrides?.baseDir ?? fixture.baseDir;
  const derivedPaths = yield* ServerConfig.deriveServerPaths(effectiveBaseDir, undefined, {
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
    baseDir: effectiveBaseDir,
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
