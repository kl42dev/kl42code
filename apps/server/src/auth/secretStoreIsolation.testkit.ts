// @effect-diagnostics nodeBuiltinImport:off - Test isolation helper checks canonical paths and builds sanitized child environments.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { SERVICE_LAUNCHER_CONTEXT_ENV, SERVICE_UNIT_ENV } from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";

const CLEARED_MANAGER_AND_HOME_ENV_KEYS = [
  "T3CODE_HOME",
  "KL42CODE_HOME",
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

const FORBIDDEN_MANAGER_AND_BUS_ENV_KEYS = [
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

const assertStrictEnvPathValue = (value: string, label: string): void => {
  if (value.trim().length === 0) {
    throw new Error(`Refusing empty path value for ${label}.`);
  }
  if (value !== value.trim()) {
    throw new Error(
      `Refusing leading or trailing whitespace in ${label}: ${JSON.stringify(value)}`,
    );
  }
  ServerConfig.assertNormalizedAbsolutePath(value, label);
};

export function buildSanitizedChildEnv(input: {
  readonly fixtureRoot: string;
  readonly baseDir?: string;
  readonly homeDir?: string;
  readonly xdgConfigHome?: string;
  readonly xdgRuntimeDir?: string;
  readonly tmpDir?: string;
  readonly extra?: Readonly<Record<string, string | undefined>>;
}): NodeJS.ProcessEnv {
  assertStrictEnvPathValue(input.fixtureRoot, "fixtureRoot");

  const explicitPathInputs: Readonly<
    Record<(typeof ISOLATED_PATH_ENV_KEYS)[number], string | undefined>
  > = {
    HOME: input.homeDir,
    T3CODE_HOME: input.baseDir,
    XDG_CONFIG_HOME: input.xdgConfigHome,
    XDG_RUNTIME_DIR: input.xdgRuntimeDir,
    TMPDIR: input.tmpDir,
  };
  if (input.extra !== undefined) {
    for (const key of FORBIDDEN_MANAGER_AND_BUS_ENV_KEYS) {
      if (input.extra[key] !== undefined) {
        throw new Error(
          `Refusing unisolated manager or bus environment override ${key}=${input.extra[key]}`,
        );
      }
    }
    if (input.extra.T3CODE_TRACE_FILE !== undefined) {
      assertStrictEnvPathValue(input.extra.T3CODE_TRACE_FILE, "env.T3CODE_TRACE_FILE");
    }
  }
  for (const key of ISOLATED_PATH_ENV_KEYS) {
    const hasExtra = input.extra !== undefined && Object.hasOwn(input.extra, key);
    const rawValue = hasExtra ? input.extra![key] : explicitPathInputs[key];
    if (hasExtra && rawValue === undefined) {
      throw new Error(`Missing required isolated environment variable env.${key}`);
    }
    if (rawValue !== undefined) {
      assertStrictEnvPathValue(rawValue, `env.${key}`);
    }
  }

  const canonicalRoot = ServerConfig.assertDisposableCanonicalPath(
    input.fixtureRoot,
    "fixtureRoot",
  );
  const isolatedDefaults: Record<string, string> = {
    HOME: input.homeDir ?? NodePath.join(canonicalRoot, "home"),
    T3CODE_HOME: input.baseDir ?? NodePath.join(canonicalRoot, "base"),
    XDG_CONFIG_HOME: input.xdgConfigHome ?? NodePath.join(canonicalRoot, "xdg-config"),
    XDG_RUNTIME_DIR: input.xdgRuntimeDir ?? NodePath.join(canonicalRoot, "xdg-runtime"),
    TMPDIR: input.tmpDir ?? NodePath.join(canonicalRoot, "tmp"),
  };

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

  for (const key of FORBIDDEN_MANAGER_AND_BUS_ENV_KEYS) {
    if (env[key] !== undefined) {
      throw new Error(`Refusing unisolated manager or bus environment override ${key}=${env[key]}`);
    }
  }

  if (env.T3CODE_TRACE_FILE !== undefined) {
    assertStrictEnvPathValue(env.T3CODE_TRACE_FILE, "env.T3CODE_TRACE_FILE");
    ServerConfig.assertIsolatedCanonicalPath(
      canonicalRoot,
      env.T3CODE_TRACE_FILE,
      "env.T3CODE_TRACE_FILE",
    );
  }

  const resolvedPaths: Array<readonly [string, string]> = [];
  for (const key of ISOLATED_PATH_ENV_KEYS) {
    const value = env[key];
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new Error(`Missing required isolated environment variable env.${key}`);
    }
    assertStrictEnvPathValue(value, `env.${key}`);
    const { canonicalCandidate } = ServerConfig.assertIsolatedCanonicalPath(
      canonicalRoot,
      value,
      `env.${key}`,
    );
    resolvedPaths.push([key, canonicalCandidate]);
  }

  for (let index = 0; index < resolvedPaths.length; index += 1) {
    const [keyA, pathA] = resolvedPaths[index]!;
    for (let otherIndex = index + 1; otherIndex < resolvedPaths.length; otherIndex += 1) {
      const [keyB, pathB] = resolvedPaths[otherIndex]!;
      if (ServerConfig.arePathsSameOrOverlapping(pathA, pathB)) {
        throw new Error(
          `Isolated environment paths env.${keyA} (${pathA}) and env.${keyB} (${pathB}) must be disjoint`,
        );
      }
    }
  }

  const derivedPaths = Effect.runSync(
    ServerConfig.deriveServerPaths(env.T3CODE_HOME!, undefined, {
      baseDirIsExplicit: true,
    }).pipe(Effect.provide(Path.layer)),
  );
  for (const key of ServerConfig.SERVER_WRITABLE_PATH_KEYS) {
    ServerConfig.assertIsolatedCanonicalPath(canonicalRoot, derivedPaths[key], key);
  }

  return env;
}

function createIsolatedHomeFixture(
  prefix: string,
  options?: { readonly createBaseDir?: boolean; readonly createStateDir?: boolean },
): IsolatedHomeFixture {
  ServerConfig.assertValidTempPrefix(prefix);
  const parentTmp = ServerConfig.assertDisposableCanonicalPath(NodeOS.tmpdir(), "TMPDIR");
  const rawRoot = NodeFS.mkdtempSync(NodePath.join(parentTmp, prefix));
  const fixtureRoot = ServerConfig.assertDisposableCanonicalPath(rawRoot, "fixtureRoot");
  const homeDir = NodePath.join(fixtureRoot, "home");
  const xdgConfigHome = NodePath.join(fixtureRoot, "xdg-config");
  const xdgRuntimeDir = NodePath.join(fixtureRoot, "xdg-runtime");
  const tmpDir = NodePath.join(fixtureRoot, "tmp");
  const baseDir = NodePath.join(fixtureRoot, "base");
  const stateDir = NodePath.join(baseDir, "userdata");

  ServerConfig.assertIsolatedCanonicalPath(fixtureRoot, baseDir, "baseDir");
  ServerConfig.assertIsolatedCanonicalPath(fixtureRoot, stateDir, "stateDir");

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

/** Build a pure `ServerConfig` for an isolated fixture without touching the filesystem. */
export const makeIsolatedServerConfig = Effect.fn("testkit.makeIsolatedServerConfig")(function* (
  fixture: Pick<IsolatedHomeFixture, "fixtureRoot" | "baseDir">,
  overrides?: Partial<ServerConfig.ServerConfig["Service"]>,
) {
  ServerConfig.assertNormalizedAbsolutePath(fixture.fixtureRoot, "fixtureRoot");
  ServerConfig.assertNormalizedAbsolutePath(fixture.baseDir, "baseDir");
  if (overrides?.baseDir !== undefined) {
    ServerConfig.assertNormalizedAbsolutePath(overrides.baseDir, "baseDir");
  }
  if (overrides?.cwd !== undefined) {
    ServerConfig.assertNormalizedAbsolutePath(overrides.cwd, "cwd");
  }
  for (const key of ServerConfig.SERVER_WRITABLE_PATH_KEYS) {
    const overrideValue = overrides?.[key];
    if (overrideValue !== undefined) {
      ServerConfig.assertNormalizedAbsolutePath(overrideValue, key);
    }
  }
  ServerConfig.assertIsolatedCanonicalPath(fixture.fixtureRoot, fixture.baseDir, "baseDir");
  const effectiveBaseDir = overrides?.baseDir ?? fixture.baseDir;
  ServerConfig.assertIsolatedCanonicalPath(fixture.fixtureRoot, effectiveBaseDir, "baseDir");
  const derivedPaths = yield* ServerConfig.deriveServerPaths(effectiveBaseDir, undefined, {
    baseDirIsExplicit: true,
  });
  const config = ServerConfig.ServerConfig.of({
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
  ServerConfig.assertIsolatedCanonicalPath(fixture.fixtureRoot, config.cwd, "cwd");
  ServerConfig.assertIsolatedCanonicalPath(fixture.fixtureRoot, config.baseDir, "baseDir");
  for (const key of ServerConfig.SERVER_WRITABLE_PATH_KEYS) {
    ServerConfig.assertIsolatedCanonicalPath(fixture.fixtureRoot, config[key], key);
  }
  return config;
});

export function seedLayoutKey(baseDir: string) {
  const directory = NodePath.join(baseDir, "private-keys");
  NodeFS.mkdirSync(directory, { mode: 0o700 });
  NodeFS.writeFileSync(
    NodePath.join(directory, "server-secret-store-key.v1"),
    Buffer.concat([
      Buffer.from([0x54, 0x33, 0x53, 0x4b, 1]),
      Buffer.from("0123456789ab4cde8123456789abcdef", "hex"),
      Buffer.alloc(32),
    ]),
    { mode: 0o600 },
  );
}
