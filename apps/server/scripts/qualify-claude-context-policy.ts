// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off globalConsole:off - Standalone CLI probe owns its subprocesses, evidence and deadlines.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { normalizeClaudeApiEndpoint } from "../src/provider/claudeEndpointNormalization.ts";

const reserveTokens = 33_000;
const defaultPromptTurns = 2;
const minPromptTurns = 2;
const maxPromptTurns = 12;
const maxUserSends = 12;
const modelPattern = /^claude-haiku-(?:4-5(?:-20251001)?|5-5)(?:\[1m\])?$/u;
const safeIdentifier = /^[\w.:[\]-]{1,120}$/u;
const invalidMacOsUsernamePattern = /[/\u0000-\u001F\u007F]/u;
const rawUnixSocketEnvVar = "ANTHROPIC_UNIX_SOCKET";
const trimmedUnixSocketEnvVar = "CLAUDE_CODE_RUNNER_MODEL_SOCKET";
const knownApiProviders = new Set<string>([
  "firstParty",
  "bedrock",
  "vertex",
  "foundry",
  "anthropicAws",
  "anthropicGoogleCloud",
  "mantle",
  "gateway",
]);
const acknowledgement = "Reply with exactly OK.";

export interface HostManagedSettingsSource {
  readonly kind: "file" | "dir" | "registry";
  readonly path: string;
  readonly regExecutable?: string;
  readonly valueName?: string;
}

export type HostManagedSettingsStatus = "absent" | "present" | "unreadable";

export interface HostManagedSettingsCheck {
  readonly status: HostManagedSettingsStatus;
}

/**
 * Host managed-settings locations that Claude Code 2.1.332 loads into `policySettings`
 * above `flagSettings` (`hr`, `EXt`, `Yed`, `AXt`, `E6r`, `SH`).
 */
export function managedSettingsPathsForPlatform(input: {
  readonly platform: NodeJS.Platform;
  readonly username?: string | undefined;
  readonly isWsl?: boolean | undefined;
}): ReadonlyArray<HostManagedSettingsSource> {
  if (input.platform === "darwin") {
    const sources: Array<HostManagedSettingsSource> = [
      { kind: "file", path: "/Library/Application Support/ClaudeCode/managed-settings.json" },
      { kind: "dir", path: "/Library/Application Support/ClaudeCode/managed-settings.d" },
    ];
    if (
      input.username !== undefined &&
      input.username !== "" &&
      input.username !== "." &&
      input.username !== ".." &&
      !invalidMacOsUsernamePattern.test(input.username)
    ) {
      sources.push({
        kind: "file",
        path: `/Library/Managed Preferences/${input.username}/com.anthropic.claudecode.plist`,
      });
    }
    sources.push({
      kind: "file",
      path: "/Library/Managed Preferences/com.anthropic.claudecode.plist",
    });
    return sources;
  }
  if (input.platform === "win32") {
    return [
      { kind: "file", path: "C:\\Program Files\\ClaudeCode\\managed-settings.json" },
      { kind: "dir", path: "C:\\Program Files\\ClaudeCode\\managed-settings.d" },
      {
        kind: "registry",
        path: "HKLM\\SOFTWARE\\Policies\\ClaudeCode",
        regExecutable: "reg.exe",
        valueName: "Settings",
      },
      {
        kind: "registry",
        path: "HKCU\\SOFTWARE\\Policies\\ClaudeCode",
        regExecutable: "reg.exe",
        valueName: "Settings",
      },
    ];
  }
  const sources: Array<HostManagedSettingsSource> = [
    { kind: "file", path: "/etc/claude-code/managed-settings.json" },
    { kind: "dir", path: "/etc/claude-code/managed-settings.d" },
  ];
  if (input.isWsl === true) {
    sources.push(
      { kind: "file", path: "/mnt/c/Program Files/ClaudeCode/managed-settings.json" },
      { kind: "dir", path: "/mnt/c/Program Files/ClaudeCode/managed-settings.d" },
      {
        kind: "registry",
        path: "HKLM\\SOFTWARE\\Policies\\ClaudeCode",
        regExecutable: "/mnt/c/Windows/System32/reg.exe",
        valueName: "Settings",
      },
      {
        kind: "registry",
        path: "HKCU\\SOFTWARE\\Policies\\ClaudeCode",
        regExecutable: "/mnt/c/Windows/System32/reg.exe",
        valueName: "Settings",
      },
    );
  }
  return sources;
}

function detectWsl(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  if (platform !== "linux") return false;
  if (env.WSL_DISTRO_NAME !== undefined || env.WSL_INTEROP !== undefined) return true;
  try {
    return /microsoft|wsl/iu.test(NodeFS.readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

function readCurrentUsername(): string | undefined {
  try {
    return NodeOS.userInfo().username;
  } catch {
    return undefined;
  }
}

function errorCode(error: unknown): string | undefined {
  return error !== null &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

/**
 * Checks whether any host managed-settings source exists or cannot be inspected.
 * Never reads raw file contents so secrets in host policy stay off probe memory and evidence.
 */
export function checkHostManagedSettings(options?: {
  readonly sources?: ReadonlyArray<HostManagedSettingsSource>;
  readonly env?: NodeJS.ProcessEnv;
}): HostManagedSettingsCheck {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone CLI probe has no Effect runtime; tests pass platform sources explicitly.
  const hostPlatform = NodeOS.platform();
  const sources =
    options?.sources ??
    managedSettingsPathsForPlatform({
      platform: hostPlatform,
      username: readCurrentUsername(),
      isWsl: detectWsl(hostPlatform, options?.env ?? process.env),
    });
  for (const source of sources) {
    if (source.kind === "file") {
      try {
        NodeFS.lstatSync(source.path);
        return { status: "present" };
      } catch (error) {
        const code = errorCode(error);
        if (code === "ENOENT" || code === "ENOTDIR") continue;
        return { status: "unreadable" };
      }
    }
    if (source.kind === "dir") {
      try {
        const stat = NodeFS.lstatSync(source.path);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return { status: "present" };
        if (NodeFS.readdirSync(source.path).length > 0) return { status: "present" };
      } catch (error) {
        const code = errorCode(error);
        if (code === "ENOENT" || code === "ENOTDIR") continue;
        return { status: "unreadable" };
      }
      continue;
    }
    const query = NodeChildProcess.spawnSync(
      source.regExecutable ?? "reg.exe",
      ["query", source.path, "/v", source.valueName ?? "Settings"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5_000,
        killSignal: "SIGKILL",
      },
    );
    if (query.status === 0) return { status: "present" };
    if (
      query.error === undefined &&
      /unable to find the specified registry key or value/iu.test(query.stderr ?? "")
    ) {
      continue;
    }
    return { status: "unreadable" };
  }
  return { status: "absent" };
}

function detectCallerTransport(env: NodeJS.ProcessEnv): "http" | "unix" {
  // ANTHROPIC_UNIX_SOCKET uses raw presence (`Ae`); CLAUDE_CODE_RUNNER_MODEL_SOCKET uses trimmed `L.str()`.
  const directSocket = env[rawUnixSocketEnvVar];
  if (typeof directSocket === "string" && directSocket.length > 0) {
    return "unix";
  }
  const runnerSocket = env[trimmedUnixSocketEnvVar];
  if (typeof runnerSocket === "string" && runnerSocket.trim().length > 0) {
    return "unix";
  }
  return "http";
}

interface HostLaunchCheck {
  readonly managedSettings: HostManagedSettingsStatus;
  readonly transport: "http" | "unix";
}

type VerifyCustomLaunch = (onRefusal: (check: HostLaunchCheck) => void) => HostLaunchCheck;

// @effect-diagnostics-next-line extendsNativeError:off -- This diagnostic stays in the standalone CLI's Promise boundary.
class QualificationError extends Error {}

function resolveCustomEndpoint(
  env: NodeJS.ProcessEnv,
): { readonly normalizedEndpoint: string; readonly apiKeyHelper: string } | undefined {
  const rawBaseUrl = env.T3_CLAUDE_QUALIFICATION_BASE_URL;
  const rawApiKeyHelper = env.T3_CLAUDE_QUALIFICATION_API_KEY_HELPER;
  if (rawBaseUrl === undefined && rawApiKeyHelper === undefined) return undefined;
  if (rawBaseUrl === undefined || rawApiKeyHelper === undefined) {
    throw new QualificationError(
      "Set both T3_CLAUDE_QUALIFICATION_BASE_URL and T3_CLAUDE_QUALIFICATION_API_KEY_HELPER together, or leave both unset.",
    );
  }
  const trimmedBaseUrl = rawBaseUrl.trim();
  const normalizedEndpoint =
    trimmedBaseUrl.length === 0 ? null : normalizeClaudeApiEndpoint(trimmedBaseUrl);
  const apiKeyHelper = rawApiKeyHelper.trim();
  if (normalizedEndpoint === null || apiKeyHelper.length === 0) {
    throw new QualificationError(
      "T3_CLAUDE_QUALIFICATION_BASE_URL must be a valid request-equivalent http(s) URL without credentials, query, fragment, or extra trailing slashes, and T3_CLAUDE_QUALIFICATION_API_KEY_HELPER must be non-empty.",
    );
  }
  return { normalizedEndpoint, apiKeyHelper };
}

function log(file: string, data: object): void {
  NodeFS.appendFileSync(file, `${JSON.stringify(data)}\n`, { mode: 0o600 });
}

function integer(value: string | undefined, maximum: number, minimum = 1): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (
    !/^\d+$/u.test(value) ||
    !Number.isSafeInteger(number) ||
    number < minimum ||
    number > maximum
  ) {
    throw new QualificationError("Invalid numeric qualification argument.");
  }
  return number;
}

function buildFixturePrompts(records: number | undefined, turns: number): string[] {
  if (records === undefined) return [];
  const loadTurns = turns - 1;
  const baseCount = Math.floor(records / loadTurns);
  const remainder = records % loadTurns;
  const prompts: string[] = [];
  let offset = 0;
  for (let turnIndex = 0; turnIndex < loadTurns; turnIndex++) {
    const count = turnIndex === 0 ? baseCount + remainder : baseCount;
    const body = Array.from(
      { length: count },
      (_, index) =>
        `Fixture ${offset + index + 1}: amber north maple seven indigo west copper nine.\n`,
    ).join("");
    offset += count;
    prompts.push(`${acknowledgement}\n\n${body}`);
  }
  prompts.push(acknowledgement);
  return prompts;
}

function preflight(
  binary: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  file: string,
  endpoint: string | undefined,
  verifyCustomLaunch: VerifyCustomLaunch | undefined,
) {
  const call = (...args: string[]) =>
    NodeChildProcess.spawnSync(binary, args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
      killSignal: "SIGKILL",
    });
  const logRefusal = (check: HostLaunchCheck) => {
    log(file, {
      binary,
      ...(endpoint === undefined ? {} : { endpoint }),
      managedSettings: check.managedSettings,
      ...(check.managedSettings !== "absent"
        ? { managedSettingsRefused: true }
        : { transportRefused: true }),
      transport: check.transport,
      turns: 0,
    });
  };
  const versionLaunchCheck = verifyCustomLaunch?.(logRefusal);
  const versionCheck = call("--version");
  const version = /^\s*(\d+\.\d+\.\d+)\s+\(Claude Code\)\s*$/u.exec(versionCheck.stdout ?? "")?.[1];
  if (versionCheck.status !== 0 || version === undefined) {
    log(file, {
      binary,
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(versionLaunchCheck === undefined
        ? {}
        : {
            managedSettings: versionLaunchCheck.managedSettings,
            transport: versionLaunchCheck.transport,
          }),
      version: null,
      versionExitCode: versionCheck.status,
      turns: 0,
    });
    throw new QualificationError("Could not verify the Claude Code version.");
  }

  const authLaunchCheck = verifyCustomLaunch?.(logRefusal);
  const check = call("auth", "status", "--json");
  let status: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(check.stdout);
    if (typeof value === "object" && value !== null) status = value as Record<string, unknown>;
  } catch {
    // Status output can contain account data. Retain only the fields below.
  }
  const apiProvider =
    endpoint === undefined
      ? status.apiProvider === "firstParty"
        ? "firstParty"
        : null
      : typeof status.apiProvider === "string" && knownApiProviders.has(status.apiProvider)
        ? status.apiProvider
        : null;
  const loggedIn = status.loggedIn === true;
  log(file, {
    binary,
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(authLaunchCheck === undefined
      ? {}
      : {
          managedSettings: authLaunchCheck.managedSettings,
          transport: authLaunchCheck.transport,
        }),
    version,
    authExitCode: check.status,
    oauthEnvironmentSupplied: env.CLAUDE_CODE_OAUTH_TOKEN !== undefined,
    loggedIn,
    apiProvider,
    turns: 0,
  });
  if (check.status !== 0 || !loggedIn || apiProvider !== "firstParty") {
    throw new QualificationError(
      endpoint === undefined
        ? "Isolated Claude Code authentication did not confirm a first-party login."
        : "Isolated Claude Code authentication did not confirm the configured endpoint route.",
    );
  }
  return version;
}

async function measure(input: {
  binary: string;
  version: string;
  endpoint: string | undefined;
  verifyCustomLaunch: VerifyCustomLaunch | undefined;
  cwd: string;
  env: NodeJS.ProcessEnv;
  file: string;
  model: string;
  modelWindow: number;
  launchWindow: number | undefined;
  sessionId: string;
  prompts: readonly string[];
  turns?: number | undefined;
  resume?: boolean;
  persist?: boolean;
}): Promise<void> {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const {
    binary,
    version,
    endpoint,
    verifyCustomLaunch,
    cwd,
    env,
    file,
    model,
    modelWindow,
    launchWindow,
    sessionId,
  } = input;
  const record = (data: object) => log(file, data);
  const expectedThreshold = launchWindow === undefined ? null : launchWindow - reserveTokens;
  const launchCheck = verifyCustomLaunch?.((check) => {
    record({
      event: "refused",
      ...(endpoint === undefined ? {} : { endpoint }),
      managedSettings: check.managedSettings,
      ...(check.managedSettings !== "absent"
        ? { managedSettingsRefused: true }
        : { transportRefused: true }),
      transport: check.transport,
      version,
      model,
      modelWindow,
      launchWindow: launchWindow ?? null,
      sessionId,
      resume: input.resume === true,
      turns: 0,
      at: new Date().toISOString(),
    });
  });
  record({
    event: "start",
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(launchCheck === undefined
      ? {}
      : { managedSettings: launchCheck.managedSettings, transport: launchCheck.transport }),
    ...(input.turns === undefined ? {} : { turns: input.turns }),
    version,
    model,
    modelWindow,
    launchWindow: launchWindow ?? null,
    reserveTokens,
    expectedThreshold,
    sessionId,
    resume: input.resume === true,
    at: new Date().toISOString(),
  });

  const prompt = new NodeStream.Readable({ objectMode: true, read() {} });
  const abortController = new AbortController();
  const deadline = setTimeout(() => abortController.abort(), 180_000);
  let child: NodeChildProcess.ChildProcess | undefined;
  let closed: Promise<void> | undefined;
  const started = performance.now();
  try {
    await using runtime = query({
      prompt: prompt as AsyncIterable<SDKUserMessage>,
      options: {
        pathToClaudeCodeExecutable: binary,
        cwd,
        env: { ...env },
        model,
        ...(input.resume ? { resume: sessionId } : { sessionId }),
        persistSession: input.persist === true,
        abortController,
        tools: [],
        settingSources: endpoint === undefined ? [] : ["user"],
        strictMcpConfig: true,
        maxTurns: 1,
        settings: {
          syncClaudeAiSkills: false,
          syncClaudeAiPlugins: false,
          ...(launchWindow === undefined ? {} : { autoCompactWindow: launchWindow }),
          env: {
            ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
            ANTHROPIC_DEFAULT_OPUS_MODEL: model,
            ANTHROPIC_DEFAULT_SONNET_MODEL: model,
            ANTHROPIC_SMALL_FAST_MODEL: model,
            CLAUDE_CODE_SUBAGENT_MODEL: model,
            ...(endpoint === undefined ? {} : { ANTHROPIC_BASE_URL: endpoint }),
            ...(launchWindow === undefined
              ? {}
              : { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(launchWindow) }),
          },
        },
        spawnClaudeCodeProcess: ({ command, args, env, cwd, signal }) => {
          const spawned = NodeChildProcess.spawn(command, args, {
            env,
            cwd,
            signal,
            stdio: "pipe",
          });
          child = spawned;
          closed = new Promise((resolve) => spawned.once("close", () => resolve()));
          spawned.stderr.resume();
          return spawned;
        },
      },
    });
    const init = await runtime.initializationResult();
    const initializeMs = Math.round(performance.now() - started);
    const readback = async (point: string) => {
      const usage = await runtime.getContextUsage({ detail: "summary" });
      const elapsedMs = Math.round(performance.now() - started);
      record({
        event: "summary",
        point,
        model: safeIdentifier.test(usage.model) ? usage.model : null,
        rawMaxTokens: usage.rawMaxTokens,
        autoCompactThreshold: usage.autoCompactThreshold ?? null,
        isAutoCompactEnabled: usage.isAutoCompactEnabled,
        totalTokens: usage.totalTokens,
        elapsedMs,
      });
      return { ...usage, elapsedMs };
    };
    const reportedProvider = init.account?.apiProvider;
    const apiProvider =
      reportedProvider !== undefined &&
      (endpoint === undefined
        ? safeIdentifier.test(reportedProvider)
        : knownApiProviders.has(reportedProvider))
        ? reportedProvider
        : null;
    const sdkVersion =
      init.claude_code_version !== undefined && /^\d+\.\d+\.\d+$/u.test(init.claude_code_version)
        ? init.claude_code_version
        : null;
    record({ event: "initialize", apiProvider, sdkVersion, initializeMs });
    const before = await readback("before-first-prompt");
    if (input.prompts.length > 0) {
      verifyCustomLaunch?.((check) => {
        record({
          event: "refused",
          ...(endpoint === undefined ? {} : { endpoint }),
          managedSettings: check.managedSettings,
          ...(check.managedSettings !== "absent"
            ? { managedSettingsRefused: true }
            : { transportRefused: true }),
          transport: check.transport,
          sessionId,
          turns: 0,
          at: new Date().toISOString(),
        });
      });
    }
    if (
      input.prompts.length > 0 &&
      (apiProvider !== "firstParty" ||
        sdkVersion !== version ||
        before.model !== model ||
        before.elapsedMs > 5_000 ||
        (expectedThreshold !== null &&
          (before.isAutoCompactEnabled !== true ||
            before.rawMaxTokens !== launchWindow ||
            before.autoCompactThreshold !== expectedThreshold)))
    ) {
      throw new QualificationError(
        "Claude readback failed the adapter's version, route, model, threshold or timing gate.",
      );
    }

    let autoBoundaryTurn: number | undefined;
    for (const [index, content] of input.prompts.entries()) {
      const turn = index + 1;
      const message: SDKUserMessage = {
        type: "user",
        message: { role: "user", content },
        parent_tool_use_id: null,
      };
      record({ event: "submit", turn, promptBytes: Buffer.byteLength(content) });
      prompt.push(message);
      let autoCompacted = false;
      for (;;) {
        const next = await runtime.next();
        if (next.done)
          throw new QualificationError("Claude closed before reporting a turn result.");
        const frame = next.value;
        if (frame.type === "system" && frame.subtype === "compact_boundary") {
          const { trigger, pre_tokens, post_tokens } = frame.compact_metadata;
          if (trigger === "auto") {
            autoCompacted = true;
            autoBoundaryTurn ??= turn;
          }
          record({ event: "compact_boundary", turn, trigger, pre_tokens, post_tokens });
        }
        if (frame.type === "assistant" && frame.parent_tool_use_id === null) {
          const { model, usage } = frame.message;
          record({
            event: "assistant",
            turn,
            model: safeIdentifier.test(model) ? model : null,
            inputTokens: usage.input_tokens,
            cacheReadTokens: usage.cache_read_input_tokens,
            cacheWriteTokens: usage.cache_creation_input_tokens,
            outputTokens: usage.output_tokens,
          });
        }
        if (frame.type !== "result") continue;
        const models = Object.entries(frame.modelUsage).map(([model, row]) => ({
          model: safeIdentifier.test(model) ? model : null,
          contextWindow: row.contextWindow,
          inputTokens: row.inputTokens,
          cacheReadInputTokens: row.cacheReadInputTokens,
          cacheCreationInputTokens: row.cacheCreationInputTokens,
          outputTokens: row.outputTokens,
        }));
        record({
          event: "result",
          turn,
          subtype: frame.subtype,
          isError: frame.is_error,
          autoCompacted,
          models,
          estimatedCostUsd: frame.total_cost_usd,
        });
        if (frame.is_error || frame.subtype !== "success")
          throw new QualificationError("Claude turn failed.");
        break;
      }
      await readback(`after-turn-${turn}`);
      if (autoBoundaryTurn !== undefined && turn > autoBoundaryTurn) {
        if (turn < input.prompts.length) {
          record({
            event: "complete",
            stoppedAfterBoundary: true,
            boundaryTurn: autoBoundaryTurn,
            turn,
          });
        }
        break;
      }
    }
  } catch (error) {
    const reason = error instanceof QualificationError ? error.message : "Claude SDK query failed.";
    record({ event: "stopped", reason });
    throw new QualificationError(reason);
  } finally {
    clearTimeout(deadline);
    prompt.destroy();
    if (closed !== undefined) {
      const killDeadline = setTimeout(() => child?.kill("SIGKILL"), 5_000);
      try {
        await closed;
      } finally {
        clearTimeout(killDeadline);
      }
    }
    record({ event: "closed", at: new Date().toISOString() });
  }
}

export async function runQualification(input?: {
  readonly argv?: ReadonlyArray<string>;
  readonly env?: NodeJS.ProcessEnv;
  readonly checkManagedSettings?: () => HostManagedSettingsCheck;
}): Promise<void> {
  const callerEnv = input?.env ?? process.env;
  const { values, positionals } = NodeUtil.parseArgs({
    ...(input?.argv === undefined ? {} : { args: [...input.argv] }),
    allowPositionals: true,
    options: {
      model: { type: "string" },
      "model-window": { type: "string" },
      "launch-window": { type: "string" },
      "peer-window": { type: "string" },
      records: { type: "string" },
      turns: { type: "string" },
      reset: { type: "boolean" },
    },
  });
  const cliBinary = callerEnv.T3_CLAUDE_QUALIFICATION_BINARY;
  const [directory] = positionals;
  if (
    cliBinary === undefined ||
    !NodePath.isAbsolute(cliBinary) ||
    positionals.length !== 1 ||
    !directory
  ) {
    throw new QualificationError(
      "Set T3_CLAUDE_QUALIFICATION_BINARY to an absolute path and pass a new output directory.",
    );
  }
  const customEndpoint = resolveCustomEndpoint(callerEnv);
  const binary = NodeFS.realpathSync(cliBinary);
  const model = values.model;
  const modelWindow = integer(values["model-window"], 1_000_000);
  const launchWindow = integer(values["launch-window"], 1_000_001);
  const peerWindow = integer(values["peer-window"], 1_000_001);
  const records = integer(values.records, 50_000);
  const explicitTurns = integer(values.turns, maxPromptTurns, minPromptTurns);
  const turns = explicitTurns ?? defaultPromptTurns;
  if (
    model === undefined
      ? Object.keys(values).length > 0 && explicitTurns === undefined
      : !modelPattern.test(model) ||
        (modelWindow !== 200_000 && modelWindow !== 1_000_000) ||
        (values.reset && explicitTurns === undefined && records === undefined)
  ) {
    throw new QualificationError(
      "Select an exact Haiku model and expected window (200000 or 1000000). Reset needs seeded history.",
    );
  }
  if (explicitTurns !== undefined && (model === undefined || records === undefined)) {
    throw new QualificationError(
      "Select an exact Haiku model and expected window (200000 or 1000000). Reset and turns need seeded history.",
    );
  }
  if (records !== undefined && records < turns - 1) {
    throw new QualificationError("Record count must be at least turns - 1.");
  }
  const sessionCount = peerWindow === undefined ? 1 : 2;
  if (records !== undefined && sessionCount * turns > maxUserSends) {
    throw new QualificationError(
      `Paid probes allow at most ${maxUserSends} user sends across sessions.`,
    );
  }
  if (
    records !== undefined &&
    modelWindow !== undefined &&
    [launchWindow, peerWindow].some(
      (window) => window !== undefined && (window < 100_000 || window >= modelWindow),
    )
  )
    throw new QualificationError(
      "Paid probes need a launch window at least 100000 and below the expected model window.",
    );

  const output = NodePath.resolve(directory);
  NodeFS.mkdirSync(output, { mode: 0o700 });
  const preflightFile = NodePath.join(output, "preflight.jsonl");
  const endpoint = customEndpoint?.normalizedEndpoint;
  const verifyCustomLaunch: VerifyCustomLaunch | undefined =
    customEndpoint === undefined
      ? undefined
      : (onRefusal) => {
          const transport = detectCallerTransport(callerEnv);
          const managedSettings = (
            input?.checkManagedSettings ?? (() => checkHostManagedSettings({ env: callerEnv }))
          )().status;
          const check: HostLaunchCheck = { managedSettings, transport };
          if (managedSettings !== "absent") {
            onRefusal(check);
            throw new QualificationError(
              "Refusing to run qualification because host managed settings exist or could not be verified absent.",
            );
          }
          if (transport !== "http") {
            onRefusal(check);
            throw new QualificationError(
              "Refusing to run qualification because Unix-socket transport environment variables are set.",
            );
          }
          return check;
        };
  const home = NodePath.join(output, "home");
  const config = NodePath.join(output, "config");
  const cwd = NodePath.join(output, "workspace");
  const tmp = NodePath.join(output, "tmp");
  for (const path of [home, config, cwd, tmp]) NodeFS.mkdirSync(path, { mode: 0o700 });
  if (customEndpoint !== undefined) {
    NodeFS.writeFileSync(
      NodePath.join(config, "settings.json"),
      `${JSON.stringify(
        {
          apiKeyHelper: customEndpoint.apiKeyHelper,
          env: { ANTHROPIC_BASE_URL: customEndpoint.normalizedEndpoint },
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
  }
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: home,
    CLAUDE_CONFIG_DIR: config,
    TMPDIR: tmp,
    CI: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    ...(customEndpoint === undefined
      ? callerEnv.CLAUDE_CODE_OAUTH_TOKEN !== undefined
        ? { CLAUDE_CODE_OAUTH_TOKEN: callerEnv.CLAUDE_CODE_OAUTH_TOKEN }
        : {}
      : { ANTHROPIC_BASE_URL: customEndpoint.normalizedEndpoint }),
  };
  const version = preflight(binary, cwd, env, preflightFile, endpoint, verifyCustomLaunch);
  if (model === undefined || modelWindow === undefined) return;

  const prompts = buildFixturePrompts(records, turns);
  const common = {
    binary,
    version,
    endpoint,
    verifyCustomLaunch,
    cwd,
    env,
    model,
    modelWindow,
    prompts,
    ...(explicitTurns === undefined ? {} : { turns: explicitTurns }),
  };
  const sessionId = NodeCrypto.randomUUID();
  const probes = [
    measure({
      ...common,
      file: NodePath.join(output, "primary.jsonl"),
      launchWindow,
      sessionId,
      persist: values.reset === true,
    }),
  ];
  if (peerWindow !== undefined) {
    probes.push(
      measure({
        ...common,
        file: NodePath.join(output, "peer.jsonl"),
        launchWindow: peerWindow,
        sessionId: NodeCrypto.randomUUID(),
      }),
    );
  }
  const results = await Promise.allSettled(probes);
  const failure = results.find((result) => result.status === "rejected");
  if (failure !== undefined) throw failure.reason;
  if (values.reset) {
    await measure({
      ...common,
      file: NodePath.join(output, "reset.jsonl"),
      launchWindow: undefined,
      sessionId,
      prompts: [],
      turns: undefined,
      resume: true,
      persist: true,
    });
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return (
      NodeFS.realpathSync(NodePath.resolve(entry)) ===
      NodeFS.realpathSync(NodeURL.fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    await runQualification();
  } catch (error) {
    const message =
      error instanceof QualificationError
        ? error.message
        : "Claude qualification stopped. Check the arguments and evidence directory.";
    console.error(message);
    process.exitCode = 1;
  }
}
