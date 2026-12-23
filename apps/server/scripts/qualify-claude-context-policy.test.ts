import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  checkHostManagedSettings,
  managedSettingsPathsForPlatform,
  runQualification,
} from "./qualify-claude-context-policy.ts";

const PROBE_SCRIPT = new URL("./qualify-claude-context-policy.ts", import.meta.url).pathname;

function buildFakeClaudeStub(input: {
  readonly nodeExecutable: string;
  readonly logFile: string;
  readonly promptsFile?: string;
  readonly authProvider?: string;
  readonly initProvider?: string;
  readonly secretMarker?: string;
  readonly boundaryOnTurn?: number;
  readonly boundaryTrigger?: "auto" | "manual";
}): string {
  const authProvider = input.authProvider ?? "firstParty";
  const initProvider = input.initProvider ?? authProvider;
  const secretMarker = input.secretMarker ?? "";
  return `#!${input.nodeExecutable}
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

const args = process.argv.slice(2);
const logFile = ${JSON.stringify(input.logFile)};
const promptsFile = ${JSON.stringify(input.promptsFile ?? null)};
const secretMarker = ${JSON.stringify(secretMarker)};
const boundaryOnTurn = ${JSON.stringify(input.boundaryOnTurn ?? null)};
const boundaryTrigger = ${JSON.stringify(input.boundaryTrigger ?? "auto")};
fs.appendFileSync(
  logFile,
  JSON.stringify({
    args,
    configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
    oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
  }) + "\\n",
);

if (args[0] === "--version") {
  process.stdout.write("2.1.321 (Claude Code)\\n");
  process.exit(0);
}

if (args[0] === "auth" && args[1] === "status") {
  if (secretMarker) {
    process.stderr.write("helper-debug: " + secretMarker + "\\n");
  }
  const settingsPath = path.join(process.env.CLAUDE_CONFIG_DIR ?? "", "settings.json");
  const hasSettings = fs.existsSync(settingsPath);
  process.stdout.write(
    JSON.stringify({
      loggedIn: true,
      apiProvider: ${JSON.stringify(authProvider)},
      apiKeySource: hasSettings ? "apiKeyHelper" : "oauth",
      extraSecretEcho: secretMarker,
    }) + "\\n",
  );
  process.exit(0);
}

if (secretMarker) {
  process.stderr.write("sdk-stderr: " + secretMarker + "\\n");
}
const sessionIdx = args.indexOf("--session-id");
const sessionArg = args.find((arg) => arg.startsWith("--session-id="));
const sessionId = sessionArg
  ? sessionArg.slice("--session-id=".length)
  : sessionIdx >= 0 && args[sessionIdx + 1]
    ? args[sessionIdx + 1]
    : "00000000-0000-4000-8000-000000000001";
const settingsIdx = args.indexOf("--settings");
const settingsArg = args.find((arg) => arg.startsWith("--settings="));
const settingsRaw = settingsArg
  ? settingsArg.slice("--settings=".length)
  : settingsIdx >= 0
    ? args[settingsIdx + 1]
    : undefined;
let launchWindow = 100000;
if (settingsRaw) {
  try {
    const parsed = JSON.parse(settingsRaw);
    if (typeof parsed.autoCompactWindow === "number") launchWindow = parsed.autoCompactWindow;
  } catch {}
}
let userTurn = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    userTurn += 1;
    const content = typeof msg.message?.content === "string" ? msg.message.content : "";
    if (promptsFile) {
      fs.appendFileSync(
        promptsFile,
        JSON.stringify({ sessionId, launchWindow, turn: userTurn, content }) + "\\n",
      );
    }
    if (boundaryOnTurn === userTurn) {
      process.stdout.write(
        JSON.stringify({
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: {
            trigger: boundaryTrigger,
            pre_tokens: 72000,
            post_tokens: 12000,
          },
          uuid: "00000000-0000-4000-8000-000000000100",
          session_id: sessionId,
        }) + "\\n",
      );
    }
    process.stdout.write(
      JSON.stringify({
        type: "assistant",
        parent_tool_use_id: null,
        uuid: "00000000-0000-4000-8000-0000000002" + String(userTurn).padStart(2, "0"),
        session_id: sessionId,
        message: {
          id: "msg_" + userTurn,
          type: "message",
          role: "assistant",
          model: "claude-haiku-4-5",
          content: [{ type: "text", text: "OK" }],
          stop_reason: "end_turn",
          usage: {
            input_tokens: 1000 * userTurn,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 2,
          },
        },
      }) + "\\n",
    );
    process.stdout.write(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 10,
        duration_api_ms: 5,
        num_turns: 1,
        result: "OK",
        total_cost_usd: 0.001,
        usage: { input_tokens: 1000 * userTurn, output_tokens: 2 },
        modelUsage: {
          "claude-haiku-4-5": {
            contextWindow: 200000,
            maxOutputTokens: 8192,
            inputTokens: 1000 * userTurn,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            outputTokens: 2,
            costUSD: 0.001,
          },
        },
        uuid: "00000000-0000-4000-8000-0000000003" + String(userTurn).padStart(2, "0"),
        session_id: sessionId,
      }) + "\\n",
    );
    return;
  }
  if (msg.type !== "control_request") return;
  const subtype = msg.request?.subtype;
  if (subtype === "initialize") {
    process.stdout.write(
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: {
            claude_code_version: "2.1.321",
            commands: [],
            agents: [],
            models: [],
            output_style: "default",
            available_output_styles: ["default"],
            account: { apiProvider: ${JSON.stringify(initProvider)} },
          },
        },
      }) + "\\n",
    );
    return;
  }
  if (subtype === "get_context_usage") {
    process.stdout.write(
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: msg.request_id,
          response: {
            model: "claude-haiku-4-5",
            rawMaxTokens: launchWindow,
            autoCompactThreshold: launchWindow - 33000,
            isAutoCompactEnabled: true,
            totalTokens: 1000 * userTurn,
          },
        },
      }) + "\\n",
    );
    return;
  }
  process.stdout.write(
    JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: msg.request_id,
        response: {},
      },
    }) + "\\n",
  );
});
rl.on("close", () => process.exit(0));
`;
}

const runProbe = (input: {
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [PROBE_SCRIPT, ...input.args], {
        env: input.env,
        stdin: "ignore",
      }),
    );
    const [stdoutChunks, stderrChunks, exitCode] = yield* Effect.all(
      [
        Stream.runCollect(Stream.decodeText(handle.stdout)),
        Stream.runCollect(Stream.decodeText(handle.stderr)),
        handle.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    return {
      exitCode: Number(exitCode),
      stdout: Array.from(stdoutChunks).join(""),
      stderr: Array.from(stderrChunks).join(""),
    };
  }).pipe(Effect.scoped);

function extractFixtureNumbers(content: string): number[] {
  return Array.from(content.matchAll(/^Fixture (\d+): /gmu), (match) => Number(match[1]));
}

function extractFlagSettingsJson(args: ReadonlyArray<string>): Record<string, unknown> | undefined {
  const inline = args.find((arg) => arg.startsWith("--settings="));
  const raw =
    inline !== undefined
      ? inline.slice("--settings=".length)
      : (() => {
          const idx = args.indexOf("--settings");
          return idx >= 0 ? args[idx + 1] : undefined;
        })();
  if (raw === undefined) return undefined;
  return JSON.parse(raw) as Record<string, unknown>;
}

describe("qualify-claude-context-policy probe", () => {
  it.live.each([
    {
      name: "base URL without helper",
      extraEnv: { T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test" },
    },
    {
      name: "helper without base URL",
      extraEnv: { T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/printf secret-helper-cmd" },
    },
    {
      name: "empty base URL with helper",
      extraEnv: {
        T3_CLAUDE_QUALIFICATION_BASE_URL: "   ",
        T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/printf secret-helper-cmd",
      },
    },
    {
      name: "base URL with empty helper",
      extraEnv: {
        T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test",
        T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "   ",
      },
    },
    {
      name: "base URL with userinfo",
      extraEnv: {
        T3_CLAUDE_QUALIFICATION_BASE_URL: "https://user:pass@proxy.example.test",
        T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/printf secret-helper-cmd",
      },
    },
    {
      name: "base URL with query string",
      extraEnv: {
        T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test?token=1",
        T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/printf secret-helper-cmd",
      },
    },
    {
      name: "base URL with double trailing slash",
      extraEnv: {
        T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test//",
        T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/printf secret-helper-cmd",
      },
    },
    {
      name: "path-scoped base URL with double trailing slash",
      extraEnv: {
        T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test/anthropic//",
        T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/printf secret-helper-cmd",
      },
    },
    {
      name: "base URL with empty query delimiter",
      extraEnv: {
        T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test?",
        T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/printf secret-helper-cmd",
      },
    },
    {
      name: "base URL with empty fragment delimiter",
      extraEnv: {
        T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test#",
        T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/printf secret-helper-cmd",
      },
    },
    {
      name: "path-scoped base URL with empty query delimiter",
      extraEnv: {
        T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test/anthropic?",
        T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/printf secret-helper-cmd",
      },
    },
    {
      name: "path-scoped base URL with empty fragment delimiter",
      extraEnv: {
        T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test/anthropic#",
        T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/printf secret-helper-cmd",
      },
    },
    {
      name: "base URL with trailing backslash",
      extraEnv: {
        T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test\\",
        T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/printf secret-helper-cmd",
      },
    },
    {
      name: "non-http base URL",
      extraEnv: {
        T3_CLAUDE_QUALIFICATION_BASE_URL: "ftp://proxy.example.test",
        T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/printf secret-helper-cmd",
      },
    },
  ])("rejects invalid custom endpoint configuration before launching ($name)", ({ extraEnv }) =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-qual-err-" });
      const stubPath = path.join(root, "fake-claude");
      const logFile = path.join(root, "invocations.jsonl");
      const outputDir = path.join(root, "out");
      yield* fs.writeFileString(
        stubPath,
        buildFakeClaudeStub({ nodeExecutable: process.execPath, logFile }),
      );
      yield* fs.chmod(stubPath, 0o700);

      const hostEnv = yield* HostProcess.Environment;
      const res = yield* runProbe({
        args: [outputDir],
        env: {
          PATH: hostEnv.PATH,
          T3_CLAUDE_QUALIFICATION_BINARY: stubPath,
          ...extraEnv,
        },
      });
      assert.notEqual(res.exitCode, 0);
      assert.isFalse(yield* fs.exists(logFile), "stub binary must never be launched");
      assert.isFalse(yield* fs.exists(outputDir), "output directory must not be created");
      assert.notInclude(res.stderr, "secret-helper-cmd");
      assert.notInclude(res.stderr, "user:pass");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "configures isolated custom endpoint settings, loads user source in SDK query, records normalized endpoint, and never leaks helper or output",
    () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-qual-custom-" });
        const stubPath = path.join(root, "fake-claude");
        const logFile = path.join(root, "invocations.jsonl");
        const outputDir = path.join(root, "out");
        const helperCmd = "/bin/sh -c 'printf FAKE_HELPER_SECRET_OUTPUT'";
        const helperOutput = "FAKE_HELPER_SECRET_OUTPUT";
        yield* fs.writeFileString(
          stubPath,
          buildFakeClaudeStub({
            nodeExecutable: process.execPath,
            logFile,
            secretMarker: helperOutput,
          }),
        );
        yield* fs.chmod(stubPath, 0o700);

        const hostEnv = yield* HostProcess.Environment;
        const res = yield* runProbe({
          args: [
            outputDir,
            "--model",
            "claude-haiku-4-5",
            "--model-window",
            "200000",
            "--launch-window",
            "100000",
          ],
          env: {
            PATH: hostEnv.PATH,
            T3_CLAUDE_QUALIFICATION_BINARY: stubPath,
            T3_CLAUDE_QUALIFICATION_BASE_URL: "https://PROXY.EXAMPLE.TEST:443/anthropic/",
            T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: helperCmd,
            CLAUDE_CODE_OAUTH_TOKEN: "ambient-oauth-must-not-leak",
          },
        });
        assert.equal(res.exitCode, 0, res.stderr);

        const settingsPath = path.join(outputDir, "config", "settings.json");
        assert.isTrue(yield* fs.exists(settingsPath));
        const settingsStat = yield* fs.stat(settingsPath);
        assert.equal(settingsStat.mode & 0o777, 0o600);
        const settings = JSON.parse(yield* fs.readFileString(settingsPath));
        assert.deepEqual(settings, {
          apiKeyHelper: helperCmd,
          env: { ANTHROPIC_BASE_URL: "https://proxy.example.test/anthropic" },
        });

        const preflightRaw = yield* fs.readFileString(path.join(outputDir, "preflight.jsonl"));
        const primaryRaw = yield* fs.readFileString(path.join(outputDir, "primary.jsonl"));
        const preflightRecord = JSON.parse(preflightRaw.trim());
        const primaryRecords = primaryRaw
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);

        assert.equal(preflightRecord.endpoint, "https://proxy.example.test/anthropic");
        assert.equal(preflightRecord.managedSettings, "absent");
        assert.equal(preflightRecord.transport, "http");
        assert.equal(preflightRecord.apiProvider, "firstParty");
        assert.equal(preflightRecord.oauthEnvironmentSupplied, false);
        assert.equal(primaryRecords[0]?.endpoint, "https://proxy.example.test/anthropic");
        assert.equal(primaryRecords[0]?.managedSettings, "absent");
        assert.equal(primaryRecords[0]?.transport, "http");

        for (const text of [preflightRaw, primaryRaw, res.stdout, res.stderr]) {
          assert.notInclude(text, helperCmd);
          assert.notInclude(text, helperOutput);
          assert.notInclude(text, "ambient-oauth-must-not-leak");
        }

        const invocations = (yield* fs.readFileString(logFile))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { args: string[]; oauth: string | null });
        for (const call of invocations) {
          assert.isNull(call.oauth);
        }
        const sdkCall = invocations.find((call) =>
          call.args.some((arg) => arg.startsWith("--setting-sources=")),
        );
        assert.isDefined(sdkCall);
        assert.include(sdkCall!.args, "--setting-sources=user");
        const flagSettings = extractFlagSettingsJson(sdkCall!.args);
        assert.equal(
          (flagSettings?.env as Record<string, unknown> | undefined)?.ANTHROPIC_BASE_URL,
          "https://proxy.example.test/anthropic",
          "probe must pin custom ANTHROPIC_BASE_URL in flag settings",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps unset custom endpoint behaviour unchanged on success and refusal", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-qual-default-" });
      const stubPath = path.join(root, "fake-claude");
      const logFile = path.join(root, "invocations.jsonl");
      const outputDir = path.join(root, "out");
      yield* fs.writeFileString(
        stubPath,
        buildFakeClaudeStub({ nodeExecutable: process.execPath, logFile }),
      );
      yield* fs.chmod(stubPath, 0o700);

      const hostEnv = yield* HostProcess.Environment;
      const res = yield* runProbe({
        args: [outputDir, "--model", "claude-haiku-4-5", "--model-window", "200000"],
        env: {
          PATH: hostEnv.PATH,
          T3_CLAUDE_QUALIFICATION_BINARY: stubPath,
          CLAUDE_CODE_OAUTH_TOKEN: "test-oauth-token",
        },
      });
      assert.equal(res.exitCode, 0, res.stderr);
      assert.isFalse(yield* fs.exists(path.join(outputDir, "config", "settings.json")));

      const preflightRecord = JSON.parse(
        (yield* fs.readFileString(path.join(outputDir, "preflight.jsonl"))).trim(),
      ) as Record<string, unknown>;
      assert.deepEqual(Object.keys(preflightRecord).toSorted(), [
        "apiProvider",
        "authExitCode",
        "binary",
        "loggedIn",
        "oauthEnvironmentSupplied",
        "turns",
        "version",
      ]);
      assert.isUndefined(preflightRecord.endpoint);
      assert.isUndefined(preflightRecord.managedSettings);
      assert.isUndefined(preflightRecord.transport);
      assert.equal(preflightRecord.oauthEnvironmentSupplied, true);
      assert.equal(preflightRecord.apiProvider, "firstParty");

      const primaryStart = JSON.parse(
        (yield* fs.readFileString(path.join(outputDir, "primary.jsonl"))).trim().split("\n")[0]!,
      ) as Record<string, unknown>;
      assert.isUndefined(primaryStart.endpoint);
      assert.isUndefined(primaryStart.managedSettings);
      assert.isUndefined(primaryStart.transport);

      const invocations = (yield* fs.readFileString(logFile))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[] });
      const sdkCall = invocations.find((call) =>
        call.args.some((arg) => arg.startsWith("--setting-sources=")),
      );
      assert.isDefined(sdkCall);
      assert.include(sdkCall!.args, "--setting-sources=");
      const flagSettings = extractFlagSettingsJson(sdkCall!.args);
      assert.isUndefined(
        (flagSettings?.env as Record<string, unknown> | undefined)?.ANTHROPIC_BASE_URL,
      );

      // Refusal with both custom-endpoint variables unset keeps legacy apiProvider: null serialization.
      const gatewayStubPath = path.join(root, "fake-claude-gateway");
      const gatewayLog = path.join(root, "gateway-invocations.jsonl");
      const refusedDir = path.join(root, "refused");
      yield* fs.writeFileString(
        gatewayStubPath,
        buildFakeClaudeStub({
          nodeExecutable: process.execPath,
          logFile: gatewayLog,
          authProvider: "gateway",
        }),
      );
      yield* fs.chmod(gatewayStubPath, 0o700);
      const refused = yield* runProbe({
        args: [refusedDir],
        env: {
          PATH: hostEnv.PATH,
          T3_CLAUDE_QUALIFICATION_BINARY: gatewayStubPath,
        },
      });
      assert.notEqual(refused.exitCode, 0);
      const refusedRecord = JSON.parse(
        (yield* fs.readFileString(path.join(refusedDir, "preflight.jsonl"))).trim(),
      ) as Record<string, unknown>;
      assert.isUndefined(refusedRecord.endpoint);
      assert.isUndefined(refusedRecord.managedSettings);
      assert.isUndefined(refusedRecord.transport);
      assert.isNull(refusedRecord.apiProvider);
      assert.include(
        refused.stderr,
        "Isolated Claude Code authentication did not confirm a first-party login.",
      );

      // Unset path does not refuse when host managed settings or socket vars exist.
      const unsetHostPolicyDir = path.join(root, "out-unset-host-policy");
      yield* Effect.tryPromise({
        try: () =>
          runQualification({
            argv: [unsetHostPolicyDir],
            env: {
              PATH: hostEnv.PATH,
              T3_CLAUDE_QUALIFICATION_BINARY: stubPath,
              CLAUDE_CODE_OAUTH_TOKEN: "test-oauth-token",
              ANTHROPIC_UNIX_SOCKET: "/tmp/unset-ignored.sock",
            },
            checkManagedSettings: () => ({ status: "present" }),
          }),
        catch: (error) => (error instanceof Error ? error.message : String(error)),
      });
      const unsetHostRecord = JSON.parse(
        (yield* fs.readFileString(path.join(unsetHostPolicyDir, "preflight.jsonl"))).trim(),
      ) as Record<string, unknown>;
      assert.isUndefined(unsetHostRecord.managedSettings);
      assert.isUndefined(unsetHostRecord.transport);
      assert.equal(unsetHostRecord.apiProvider, "firstParty");

      // Unset invalid-argument refusals preserve the exact 682aedd18e diagnostic when --turns is absent.
      const invalidArgsStubPath = path.join(root, "fake-claude-invalid-args");
      const invalidArgsLog = path.join(root, "invalid-args-invocations.jsonl");
      yield* fs.writeFileString(
        invalidArgsStubPath,
        buildFakeClaudeStub({ nodeExecutable: process.execPath, logFile: invalidArgsLog }),
      );
      yield* fs.chmod(invalidArgsStubPath, 0o700);
      for (const invalidCase of [
        {
          dir: path.join(root, "invalid-model"),
          args: ["--model", "claude-sonnet-4-6", "--model-window", "200000"],
        },
        {
          dir: path.join(root, "reset-without-records"),
          args: ["--model", "claude-haiku-4-5", "--model-window", "200000", "--reset"],
        },
      ]) {
        const invalidRes = yield* runProbe({
          args: [invalidCase.dir, ...invalidCase.args],
          env: {
            PATH: hostEnv.PATH,
            T3_CLAUDE_QUALIFICATION_BINARY: invalidArgsStubPath,
          },
        });
        assert.notEqual(invalidRes.exitCode, 0);
        assert.equal(
          invalidRes.stderr.trim(),
          "Select an exact Haiku model and expected window (200000 or 1000000). Reset needs seeded history.",
        );
        assert.isFalse(yield* fs.exists(invalidArgsLog), "stub binary must never be launched");
        assert.isFalse(yield* fs.exists(invalidCase.dir), "output directory must not be created");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "records allowlisted SDK apiProvider identifiers in the custom branch and omits unlisted strings on refusal",
    () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-qual-provider-" });
        const hostEnv = yield* HostProcess.Environment;

        // Allowlisted non-firstParty SDK identifier is recorded and fails closed.
        const gatewayStub = path.join(root, "fake-claude-gateway");
        const gatewayLog = path.join(root, "gateway.jsonl");
        const gatewayOut = path.join(root, "out-gateway");
        yield* fs.writeFileString(
          gatewayStub,
          buildFakeClaudeStub({
            nodeExecutable: process.execPath,
            logFile: gatewayLog,
            authProvider: "gateway",
          }),
        );
        yield* fs.chmod(gatewayStub, 0o700);
        const gatewayRes = yield* runProbe({
          args: [gatewayOut],
          env: {
            PATH: hostEnv.PATH,
            T3_CLAUDE_QUALIFICATION_BINARY: gatewayStub,
            T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test",
            T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/true",
          },
        });
        assert.notEqual(gatewayRes.exitCode, 0);
        const gatewayRecord = JSON.parse(
          (yield* fs.readFileString(path.join(gatewayOut, "preflight.jsonl"))).trim(),
        ) as Record<string, unknown>;
        assert.equal(gatewayRecord.endpoint, "https://proxy.example.test");
        assert.equal(gatewayRecord.apiProvider, "gateway");

        // Unlisted provider string in preflight fails closed and is never recorded.
        const unlistedToken = "unlisted-secret-provider-value";
        const unlistedStub = path.join(root, "fake-claude-unlisted");
        const unlistedLog = path.join(root, "unlisted.jsonl");
        const unlistedOut = path.join(root, "out-unlisted");
        yield* fs.writeFileString(
          unlistedStub,
          buildFakeClaudeStub({
            nodeExecutable: process.execPath,
            logFile: unlistedLog,
            authProvider: unlistedToken,
          }),
        );
        yield* fs.chmod(unlistedStub, 0o700);
        const unlistedRes = yield* runProbe({
          args: [unlistedOut],
          env: {
            PATH: hostEnv.PATH,
            T3_CLAUDE_QUALIFICATION_BINARY: unlistedStub,
            T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test",
            T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/true",
          },
        });
        assert.notEqual(unlistedRes.exitCode, 0);
        const unlistedRaw = yield* fs.readFileString(path.join(unlistedOut, "preflight.jsonl"));
        assert.notInclude(unlistedRaw, unlistedToken);
        assert.notInclude(unlistedRes.stderr, unlistedToken);
        assert.isNull((JSON.parse(unlistedRaw.trim()) as Record<string, unknown>).apiProvider);

        // Unlisted provider string in SDK initialize fails the paid gate and is never recorded.
        const initUnlistedStub = path.join(root, "fake-claude-init-unlisted");
        const initUnlistedLog = path.join(root, "init-unlisted.jsonl");
        const initUnlistedOut = path.join(root, "out-init-unlisted");
        yield* fs.writeFileString(
          initUnlistedStub,
          buildFakeClaudeStub({
            nodeExecutable: process.execPath,
            logFile: initUnlistedLog,
            authProvider: "firstParty",
            initProvider: unlistedToken,
          }),
        );
        yield* fs.chmod(initUnlistedStub, 0o700);
        const initUnlistedRes = yield* runProbe({
          args: [
            initUnlistedOut,
            "--model",
            "claude-haiku-4-5",
            "--model-window",
            "200000",
            "--launch-window",
            "100000",
            "--records",
            "4",
          ],
          env: {
            PATH: hostEnv.PATH,
            T3_CLAUDE_QUALIFICATION_BINARY: initUnlistedStub,
            T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test",
            T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/true",
          },
        });
        assert.notEqual(initUnlistedRes.exitCode, 0);
        const primaryRaw = yield* fs.readFileString(path.join(initUnlistedOut, "primary.jsonl"));
        assert.notInclude(primaryRaw, unlistedToken);
        const initRecord = primaryRaw
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>)
          .find((entry) => entry.event === "initialize");
        assert.isDefined(initRecord);
        assert.isNull(initRecord!.apiProvider);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "splits --records evenly across --turns - 1 load turns with remainder on the first and keeps default --turns 2 byte-for-byte unchanged",
    () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-qual-split-" });
        const hostEnv = yield* HostProcess.Environment;

        // 1. Multi-turn split with remainder: 11 records across --turns 4 -> [5, 3, 3, 0].
        const splitStub = path.join(root, "fake-claude-split");
        const splitLog = path.join(root, "split-invocations.jsonl");
        const splitPromptsFile = path.join(root, "split-prompts.jsonl");
        const splitOut = path.join(root, "out-split");
        yield* fs.writeFileString(
          splitStub,
          buildFakeClaudeStub({
            nodeExecutable: process.execPath,
            logFile: splitLog,
            promptsFile: splitPromptsFile,
          }),
        );
        yield* fs.chmod(splitStub, 0o700);
        const splitRes = yield* runProbe({
          args: [
            splitOut,
            "--model",
            "claude-haiku-4-5",
            "--model-window",
            "200000",
            "--launch-window",
            "100000",
            "--records",
            "11",
            "--turns",
            "4",
          ],
          env: {
            PATH: hostEnv.PATH,
            T3_CLAUDE_QUALIFICATION_BINARY: splitStub,
            T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test",
            T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/true",
          },
        });
        assert.equal(splitRes.exitCode, 0, splitRes.stderr);
        const splitPrompts = (yield* fs.readFileString(splitPromptsFile))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { turn: number; content: string });
        assert.lengthOf(splitPrompts, 4);
        assert.deepEqual(
          splitPrompts.map((entry) => extractFixtureNumbers(entry.content)),
          [[1, 2, 3, 4, 5], [6, 7, 8], [9, 10, 11], []],
        );
        for (const entry of splitPrompts.slice(0, 3)) {
          assert.isTrue(entry.content.startsWith("Reply with exactly OK.\n\nFixture "));
        }
        assert.equal(splitPrompts[3]!.content, "Reply with exactly OK.");

        const splitEvents = (yield* fs.readFileString(path.join(splitOut, "primary.jsonl")))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        assert.deepEqual(
          splitEvents.filter((entry) => entry.event === "submit").map((entry) => entry.turn),
          [1, 2, 3, 4],
        );
        assert.deepEqual(
          splitEvents.filter((entry) => entry.event === "result").map((entry) => entry.turn),
          [1, 2, 3, 4],
        );
        assert.deepEqual(
          splitEvents.filter((entry) => entry.event === "summary").map((entry) => entry.point),
          ["before-first-prompt", "after-turn-1", "after-turn-2", "after-turn-3", "after-turn-4"],
        );
        assert.isUndefined(splitEvents.find((entry) => entry.stoppedAfterBoundary === true));

        // 2. Default (omitted --turns) is 2 turns byte-for-byte identical, with no extra stop record
        // even when turn 1 reports an auto compact_boundary.
        const defaultStub = path.join(root, "fake-claude-default");
        const defaultLog = path.join(root, "default-invocations.jsonl");
        const defaultPromptsFile = path.join(root, "default-prompts.jsonl");
        const defaultOut = path.join(root, "out-default");
        yield* fs.writeFileString(
          defaultStub,
          buildFakeClaudeStub({
            nodeExecutable: process.execPath,
            logFile: defaultLog,
            promptsFile: defaultPromptsFile,
            boundaryOnTurn: 1,
            boundaryTrigger: "auto",
          }),
        );
        yield* fs.chmod(defaultStub, 0o700);
        const defaultRes = yield* runProbe({
          args: [
            defaultOut,
            "--model",
            "claude-haiku-4-5",
            "--model-window",
            "200000",
            "--launch-window",
            "100000",
            "--records",
            "5",
          ],
          env: {
            PATH: hostEnv.PATH,
            T3_CLAUDE_QUALIFICATION_BINARY: defaultStub,
          },
        });
        assert.equal(defaultRes.exitCode, 0, defaultRes.stderr);
        const defaultPrompts = (yield* fs.readFileString(defaultPromptsFile))
          .trim()
          .split("\n")
          .map((line) => {
            const parsed = JSON.parse(line) as { turn: number; content: string };
            return { turn: parsed.turn, content: parsed.content };
          });
        assert.deepEqual(defaultPrompts, [
          {
            turn: 1,
            content:
              "Reply with exactly OK.\n\n" +
              "Fixture 1: amber north maple seven indigo west copper nine.\n" +
              "Fixture 2: amber north maple seven indigo west copper nine.\n" +
              "Fixture 3: amber north maple seven indigo west copper nine.\n" +
              "Fixture 4: amber north maple seven indigo west copper nine.\n" +
              "Fixture 5: amber north maple seven indigo west copper nine.\n",
          },
          { turn: 2, content: "Reply with exactly OK." },
        ]);
        const defaultEvents = (yield* fs.readFileString(path.join(defaultOut, "primary.jsonl")))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        assert.isUndefined(defaultEvents[0]?.turns);
        assert.isUndefined(defaultEvents.find((entry) => entry.stoppedAfterBoundary === true));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "stops sending once one further turn completes after an auto compact_boundary, and does not stop on manual boundaries",
    () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-qual-boundary-" });
        const hostEnv = yield* HostProcess.Environment;

        // Auto boundary on turn 2 of 6: completes turn 3, skips turns 4..6, writes stoppedAfterBoundary record.
        const autoStub = path.join(root, "fake-claude-auto");
        const autoLog = path.join(root, "auto-invocations.jsonl");
        const autoPromptsFile = path.join(root, "auto-prompts.jsonl");
        const autoOut = path.join(root, "out-auto");
        yield* fs.writeFileString(
          autoStub,
          buildFakeClaudeStub({
            nodeExecutable: process.execPath,
            logFile: autoLog,
            promptsFile: autoPromptsFile,
            boundaryOnTurn: 2,
            boundaryTrigger: "auto",
          }),
        );
        yield* fs.chmod(autoStub, 0o700);
        const autoRes = yield* runProbe({
          args: [
            autoOut,
            "--model",
            "claude-haiku-4-5",
            "--model-window",
            "200000",
            "--launch-window",
            "100000",
            "--records",
            "10",
            "--turns",
            "6",
          ],
          env: {
            PATH: hostEnv.PATH,
            T3_CLAUDE_QUALIFICATION_BINARY: autoStub,
            T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test",
            T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/true",
          },
        });
        assert.equal(autoRes.exitCode, 0, autoRes.stderr);
        const autoPrompts = (yield* fs.readFileString(autoPromptsFile))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { turn: number });
        assert.deepEqual(
          autoPrompts.map((entry) => entry.turn),
          [1, 2, 3],
        );
        const autoEvents = (yield* fs.readFileString(path.join(autoOut, "primary.jsonl")))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const boundaryRecord = autoEvents.find((entry) => entry.event === "compact_boundary");
        assert.deepEqual(boundaryRecord, {
          event: "compact_boundary",
          turn: 2,
          trigger: "auto",
          pre_tokens: 72000,
          post_tokens: 12000,
        });
        assert.deepEqual(autoEvents.at(-2), {
          event: "complete",
          stoppedAfterBoundary: true,
          boundaryTurn: 2,
          turn: 3,
        });
        assert.equal(autoEvents.at(-1)?.event, "closed");

        // Manual boundary on turn 2 of 5 does not stop early.
        const manualStub = path.join(root, "fake-claude-manual");
        const manualLog = path.join(root, "manual-invocations.jsonl");
        const manualPromptsFile = path.join(root, "manual-prompts.jsonl");
        const manualOut = path.join(root, "out-manual");
        yield* fs.writeFileString(
          manualStub,
          buildFakeClaudeStub({
            nodeExecutable: process.execPath,
            logFile: manualLog,
            promptsFile: manualPromptsFile,
            boundaryOnTurn: 2,
            boundaryTrigger: "manual",
          }),
        );
        yield* fs.chmod(manualStub, 0o700);
        const manualRes = yield* runProbe({
          args: [
            manualOut,
            "--model",
            "claude-haiku-4-5",
            "--model-window",
            "200000",
            "--launch-window",
            "100000",
            "--records",
            "8",
            "--turns",
            "5",
          ],
          env: {
            PATH: hostEnv.PATH,
            T3_CLAUDE_QUALIFICATION_BINARY: manualStub,
            T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test",
            T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/true",
          },
        });
        assert.equal(manualRes.exitCode, 0, manualRes.stderr);
        const manualPrompts = (yield* fs.readFileString(manualPromptsFile))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { turn: number });
        assert.deepEqual(
          manualPrompts.map((entry) => entry.turn),
          [1, 2, 3, 4, 5],
        );
        const manualEvents = (yield* fs.readFileString(path.join(manualOut, "primary.jsonl")))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        assert.isUndefined(manualEvents.find((entry) => entry.stoppedAfterBoundary === true));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    {
      name: "turns below 2",
      extraArgs: ["--records", "10", "--turns", "1"],
      expectedError: "Invalid numeric qualification argument.",
    },
    {
      name: "turns above 12",
      extraArgs: ["--records", "20", "--turns", "13"],
      expectedError: "Invalid numeric qualification argument.",
    },
    {
      name: "turns without records",
      extraArgs: ["--turns", "4"],
      expectedError: "Reset and turns need seeded history.",
    },
    {
      name: "records smaller than turns - 1",
      extraArgs: ["--records", "3", "--turns", "6"],
      expectedError: "Record count must be at least turns - 1.",
    },
    {
      name: "paired run exceeding 12 user sends",
      extraArgs: ["--peer-window", "125000", "--records", "20", "--turns", "7"],
      expectedError: "Paid probes allow at most 12 user sends across sessions.",
    },
  ])(
    "refuses invalid --turns or over-budget combinations before launching ($name)",
    ({ extraArgs, expectedError }) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-qual-limit-" });
        const stubPath = path.join(root, "fake-claude");
        const logFile = path.join(root, "invocations.jsonl");
        const outputDir = path.join(root, "out");
        yield* fs.writeFileString(
          stubPath,
          buildFakeClaudeStub({ nodeExecutable: process.execPath, logFile }),
        );
        yield* fs.chmod(stubPath, 0o700);

        const hostEnv = yield* HostProcess.Environment;
        const res = yield* runProbe({
          args: [
            outputDir,
            "--model",
            "claude-haiku-4-5",
            "--model-window",
            "200000",
            "--launch-window",
            "100000",
            ...extraArgs,
          ],
          env: {
            PATH: hostEnv.PATH,
            T3_CLAUDE_QUALIFICATION_BINARY: stubPath,
          },
        });
        assert.notEqual(res.exitCode, 0);
        assert.include(res.stderr, expectedError);
        assert.isFalse(yield* fs.exists(logFile), "stub binary must never be launched");
        assert.isFalse(yield* fs.exists(outputDir), "output directory must not be created");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("allows a paired run at the 12-send limit (--turns 6 with --peer-window)", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-qual-pair6-" });
      const stubPath = path.join(root, "fake-claude");
      const logFile = path.join(root, "invocations.jsonl");
      const promptsFile = path.join(root, "prompts.jsonl");
      const outputDir = path.join(root, "out");
      yield* fs.writeFileString(
        stubPath,
        buildFakeClaudeStub({
          nodeExecutable: process.execPath,
          logFile,
          promptsFile,
        }),
      );
      yield* fs.chmod(stubPath, 0o700);

      const hostEnv = yield* HostProcess.Environment;
      const res = yield* runProbe({
        args: [
          outputDir,
          "--model",
          "claude-haiku-4-5",
          "--model-window",
          "200000",
          "--launch-window",
          "100000",
          "--peer-window",
          "125000",
          "--records",
          "10",
          "--turns",
          "6",
        ],
        env: {
          PATH: hostEnv.PATH,
          T3_CLAUDE_QUALIFICATION_BINARY: stubPath,
        },
      });
      assert.equal(res.exitCode, 0, res.stderr);
      const primarySubmits = (yield* fs.readFileString(path.join(outputDir, "primary.jsonl")))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((entry) => entry.event === "submit");
      const peerSubmits = (yield* fs.readFileString(path.join(outputDir, "peer.jsonl")))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((entry) => entry.event === "submit");
      assert.lengthOf(primarySubmits, 6);
      assert.lengthOf(peerSubmits, 6);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    {
      name: "ANTHROPIC_UNIX_SOCKET",
      envVar: "ANTHROPIC_UNIX_SOCKET",
      value: "/tmp/secret-socket-path.sock",
      expectRefused: true,
    },
    {
      name: "ANTHROPIC_UNIX_SOCKET whitespace-only (raw presence)",
      envVar: "ANTHROPIC_UNIX_SOCKET",
      value: "   ",
      expectRefused: true,
    },
    {
      name: "CLAUDE_CODE_RUNNER_MODEL_SOCKET",
      envVar: "CLAUDE_CODE_RUNNER_MODEL_SOCKET",
      value: "/tmp/secret-socket-path.sock",
      expectRefused: true,
    },
    {
      name: "CLAUDE_CODE_RUNNER_MODEL_SOCKET whitespace-only (trimmed presence)",
      envVar: "CLAUDE_CODE_RUNNER_MODEL_SOCKET",
      value: "   ",
      expectRefused: false,
    },
  ])(
    "applies native Unix-socket transport presence rules before launch ($name)",
    ({ envVar, value, expectRefused }) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-qual-sock-" });
        const stubPath = path.join(root, "fake-claude");
        const logFile = path.join(root, "invocations.jsonl");
        const outputDir = path.join(root, "out");
        yield* fs.writeFileString(
          stubPath,
          buildFakeClaudeStub({ nodeExecutable: process.execPath, logFile }),
        );
        yield* fs.chmod(stubPath, 0o700);

        const hostEnv = yield* HostProcess.Environment;
        const res = yield* runProbe({
          args: [outputDir],
          env: {
            PATH: hostEnv.PATH,
            T3_CLAUDE_QUALIFICATION_BINARY: stubPath,
            T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test",
            T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/true",
            [envVar]: value,
          },
        });
        const preflightRaw = yield* fs.readFileString(path.join(outputDir, "preflight.jsonl"));
        const preflightRecord = JSON.parse(preflightRaw.trim()) as Record<string, unknown>;
        assert.equal(preflightRecord.endpoint, "https://proxy.example.test");
        if (expectRefused) {
          assert.notEqual(res.exitCode, 0);
          assert.isFalse(yield* fs.exists(logFile), "stub binary must never be launched");
          assert.equal(preflightRecord.transport, "unix");
          assert.equal(preflightRecord.transportRefused, true);
          assert.equal(preflightRecord.turns, 0);
          if (value.trim().length > 0) {
            assert.notInclude(preflightRaw, value);
            assert.notInclude(res.stderr, value);
          }
        } else {
          assert.equal(res.exitCode, 0, res.stderr);
          assert.isTrue(yield* fs.exists(logFile));
          assert.equal(preflightRecord.transport, "http");
          assert.equal(preflightRecord.managedSettings, "absent");
          assert.equal(preflightRecord.apiProvider, "firstParty");
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "checks platform managed-settings sources and refuses before launch without leaking raw settings",
    () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        // Per-platform paths match Claude Code 2.1.332 managed-settings sources.
        assert.deepEqual(
          managedSettingsPathsForPlatform({ platform: "darwin", username: "alice" }).map(
            (source) => source.path,
          ),
          [
            "/Library/Application Support/ClaudeCode/managed-settings.json",
            "/Library/Application Support/ClaudeCode/managed-settings.d",
            "/Library/Managed Preferences/alice/com.anthropic.claudecode.plist",
            "/Library/Managed Preferences/com.anthropic.claudecode.plist",
          ],
        );
        assert.deepEqual(
          managedSettingsPathsForPlatform({ platform: "darwin", username: "../bad" }).map(
            (source) => source.path,
          ),
          [
            "/Library/Application Support/ClaudeCode/managed-settings.json",
            "/Library/Application Support/ClaudeCode/managed-settings.d",
            "/Library/Managed Preferences/com.anthropic.claudecode.plist",
          ],
        );
        assert.deepEqual(
          managedSettingsPathsForPlatform({ platform: "linux", isWsl: false }).map(
            (source) => source.path,
          ),
          ["/etc/claude-code/managed-settings.json", "/etc/claude-code/managed-settings.d"],
        );
        assert.deepEqual(
          managedSettingsPathsForPlatform({ platform: "linux", isWsl: true }).map(
            (source) => source.path,
          ),
          [
            "/etc/claude-code/managed-settings.json",
            "/etc/claude-code/managed-settings.d",
            "/mnt/c/Program Files/ClaudeCode/managed-settings.json",
            "/mnt/c/Program Files/ClaudeCode/managed-settings.d",
            "HKLM\\SOFTWARE\\Policies\\ClaudeCode",
            "HKCU\\SOFTWARE\\Policies\\ClaudeCode",
          ],
        );
        assert.deepEqual(
          managedSettingsPathsForPlatform({ platform: "win32" }).map((source) => source.path),
          [
            "C:\\Program Files\\ClaudeCode\\managed-settings.json",
            "C:\\Program Files\\ClaudeCode\\managed-settings.d",
            "HKLM\\SOFTWARE\\Policies\\ClaudeCode",
            "HKCU\\SOFTWARE\\Policies\\ClaudeCode",
          ],
        );

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-qual-managed-" });
        const managedFile = path.join(root, "managed-settings.json");
        const managedDir = path.join(root, "managed-settings.d");
        const plistFile = path.join(root, "com.anthropic.claudecode.plist");
        const sources = [
          { kind: "file" as const, path: managedFile },
          { kind: "dir" as const, path: managedDir },
          { kind: "file" as const, path: plistFile },
        ];

        assert.deepEqual(checkHostManagedSettings({ sources }), { status: "absent" });
        yield* fs.makeDirectory(managedDir, { recursive: true });
        assert.deepEqual(checkHostManagedSettings({ sources }), { status: "absent" });
        yield* fs.writeFileString(path.join(managedDir, "10-override.json"), "{}");
        assert.deepEqual(checkHostManagedSettings({ sources }), { status: "present" });
        yield* fs.remove(path.join(managedDir, "10-override.json"));
        assert.deepEqual(checkHostManagedSettings({ sources }), { status: "absent" });

        const managedSecret = "MANAGED_POLICY_SECRET_VALUE_999";
        yield* fs.writeFileString(
          managedFile,
          JSON.stringify({
            env: {
              ANTHROPIC_BASE_URL: "https://managed-override.example.test",
              ANTHROPIC_API_KEY: managedSecret,
            },
          }),
        );
        assert.deepEqual(checkHostManagedSettings({ sources }), { status: "present" });

        const stubPath = path.join(root, "fake-claude");
        const logFile = path.join(root, "invocations.jsonl");
        yield* fs.writeFileString(
          stubPath,
          buildFakeClaudeStub({ nodeExecutable: process.execPath, logFile }),
        );
        yield* fs.chmod(stubPath, 0o700);

        for (const scenario of [
          {
            name: "present",
            check: () => checkHostManagedSettings({ sources }),
            expectedStatus: "present",
          },
          {
            name: "unreadable",
            check: () => ({ status: "unreadable" as const }),
            expectedStatus: "unreadable",
          },
        ]) {
          const outputDir = path.join(root, `out-${scenario.name}`);
          const outcome = yield* Effect.tryPromise({
            try: () =>
              runQualification({
                argv: [outputDir],
                env: {
                  T3_CLAUDE_QUALIFICATION_BINARY: stubPath,
                  T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test",
                  T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/true",
                },
                checkManagedSettings: scenario.check,
              }),
            catch: (error) => (error instanceof Error ? error.message : String(error)),
          }).pipe(Effect.result);
          assert.equal(outcome._tag, "Failure", scenario.name);
          const errorMessage = outcome._tag === "Failure" ? outcome.failure : "";
          assert.notInclude(errorMessage, managedSecret);
          assert.notInclude(errorMessage, "managed-override.example.test");
          assert.isFalse(yield* fs.exists(logFile), "stub binary must never be launched");
          const preflightRaw = yield* fs.readFileString(path.join(outputDir, "preflight.jsonl"));
          const preflightRecord = JSON.parse(preflightRaw.trim()) as Record<string, unknown>;
          assert.equal(preflightRecord.endpoint, "https://proxy.example.test");
          assert.equal(preflightRecord.managedSettings, scenario.expectedStatus);
          assert.equal(preflightRecord.managedSettingsRefused, true);
          assert.equal(preflightRecord.transport, "http");
          assert.equal(preflightRecord.turns, 0);
          assert.notInclude(preflightRaw, managedSecret);
          assert.notInclude(preflightRaw, "managed-override.example.test");
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "re-checks host managed settings at every custom-endpoint launch and refuses later launches if policy arrives mid-run",
    () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-qual-perlaunch-" });

        // 1. Policy appears after --version and before auth status -> refuses auth status launch.
        const authLog = path.join(root, "auth-invocations.jsonl");
        const authStub = path.join(root, "fake-claude-auth");
        const authOut = path.join(root, "out-auth");
        yield* fs.writeFileString(
          authStub,
          buildFakeClaudeStub({ nodeExecutable: process.execPath, logFile: authLog }),
        );
        yield* fs.chmod(authStub, 0o700);
        let authChecks = 0;
        const authOutcome = yield* Effect.tryPromise({
          try: () =>
            runQualification({
              argv: [authOut],
              env: {
                T3_CLAUDE_QUALIFICATION_BINARY: authStub,
                T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test",
                T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/true",
              },
              checkManagedSettings: () => {
                authChecks += 1;
                return { status: authChecks <= 1 ? "absent" : "present" };
              },
            }),
          catch: (error) => (error instanceof Error ? error.message : String(error)),
        }).pipe(Effect.result);
        assert.equal(authOutcome._tag, "Failure");
        assert.equal(authChecks, 2);
        const authInvocations = (yield* fs.readFileString(authLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { args: string[] });
        assert.lengthOf(authInvocations, 1);
        assert.deepEqual(authInvocations[0]?.args, ["--version"]);
        const authPreflight = JSON.parse(
          (yield* fs.readFileString(path.join(authOut, "preflight.jsonl"))).trim(),
        ) as Record<string, unknown>;
        assert.equal(authPreflight.managedSettings, "present");
        assert.equal(authPreflight.managedSettingsRefused, true);
        assert.equal(authPreflight.transport, "http");

        // 2. Policy appears after preflight and before primary.jsonl SDK launch -> refuses primary without launching SDK.
        const primaryLog = path.join(root, "primary-invocations.jsonl");
        const primaryStub = path.join(root, "fake-claude-primary");
        const primaryOut = path.join(root, "out-primary");
        yield* fs.writeFileString(
          primaryStub,
          buildFakeClaudeStub({ nodeExecutable: process.execPath, logFile: primaryLog }),
        );
        yield* fs.chmod(primaryStub, 0o700);
        let primaryChecks = 0;
        const primaryOutcome = yield* Effect.tryPromise({
          try: () =>
            runQualification({
              argv: [
                primaryOut,
                "--model",
                "claude-haiku-4-5",
                "--model-window",
                "200000",
                "--launch-window",
                "100000",
              ],
              env: {
                T3_CLAUDE_QUALIFICATION_BINARY: primaryStub,
                T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test",
                T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/true",
              },
              checkManagedSettings: () => {
                primaryChecks += 1;
                return { status: primaryChecks <= 2 ? "absent" : "present" };
              },
            }),
          catch: (error) => (error instanceof Error ? error.message : String(error)),
        }).pipe(Effect.result);
        assert.equal(primaryOutcome._tag, "Failure");
        assert.equal(primaryChecks, 3);
        const primaryInvocations = (yield* fs.readFileString(primaryLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { args: string[] });
        assert.lengthOf(primaryInvocations, 2, "SDK must not launch once primary check fails");
        const primaryRecords = (yield* fs.readFileString(path.join(primaryOut, "primary.jsonl")))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        assert.equal(primaryRecords[0]?.event, "refused");
        assert.equal(primaryRecords[0]?.managedSettings, "present");
        assert.equal(primaryRecords[0]?.managedSettingsRefused, true);
        assert.equal(primaryRecords[0]?.transport, "http");
        assert.isFalse(primaryRecords.some((entry) => entry.event === "start"));

        // 3. Policy appears after primary finishes and before reset.jsonl launches -> refuses reset without launching SDK.
        const resetLog = path.join(root, "reset-invocations.jsonl");
        const resetStub = path.join(root, "fake-claude-reset");
        const resetOut = path.join(root, "out-reset");
        yield* fs.writeFileString(
          resetStub,
          buildFakeClaudeStub({ nodeExecutable: process.execPath, logFile: resetLog }),
        );
        yield* fs.chmod(resetStub, 0o700);
        let resetChecks = 0;
        const resetOutcome = yield* Effect.tryPromise({
          try: () =>
            runQualification({
              argv: [
                resetOut,
                "--model",
                "claude-haiku-4-5",
                "--model-window",
                "200000",
                "--launch-window",
                "100000",
                "--records",
                "4",
                "--reset",
              ],
              env: {
                T3_CLAUDE_QUALIFICATION_BINARY: resetStub,
                T3_CLAUDE_QUALIFICATION_BASE_URL: "https://proxy.example.test",
                T3_CLAUDE_QUALIFICATION_API_KEY_HELPER: "/bin/true",
              },
              checkManagedSettings: () => {
                resetChecks += 1;
                // 1: --version, 2: auth status, 3: primary launch, 4: primary pre-prompt, 5: reset launch
                return { status: resetChecks <= 4 ? "absent" : "present" };
              },
            }),
          catch: (error) => (error instanceof Error ? error.message : String(error)),
        }).pipe(Effect.result);
        assert.equal(resetOutcome._tag, "Failure");
        assert.equal(resetChecks, 5);
        const resetInvocations = (yield* fs.readFileString(resetLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { args: string[] });
        assert.lengthOf(resetInvocations, 3, "reset SDK must not launch once reset check fails");
        const resetRecords = (yield* fs.readFileString(path.join(resetOut, "reset.jsonl")))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        assert.equal(resetRecords[0]?.event, "refused");
        assert.equal(resetRecords[0]?.managedSettings, "present");
        assert.equal(resetRecords[0]?.managedSettingsRefused, true);
        assert.equal(resetRecords[0]?.transport, "http");
        assert.isFalse(resetRecords.some((entry) => entry.event === "start"));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
