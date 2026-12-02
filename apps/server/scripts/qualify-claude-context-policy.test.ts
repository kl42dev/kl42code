import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const PROBE_SCRIPT = new URL("./qualify-claude-context-policy.ts", import.meta.url).pathname;

function buildFakeClaudeStub(input: {
  readonly nodeExecutable: string;
  readonly logFile: string;
  readonly authProvider?: string;
  readonly secretMarker?: string;
}): string {
  const authProvider = input.authProvider ?? "firstParty";
  const secretMarker = input.secretMarker ?? "";
  return `#!${input.nodeExecutable}
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

const args = process.argv.slice(2);
const logFile = ${JSON.stringify(input.logFile)};
const secretMarker = ${JSON.stringify(secretMarker)};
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
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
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
            account: { apiProvider: ${JSON.stringify(authProvider)} },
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
            rawMaxTokens: 100000,
            autoCompactThreshold: 67000,
            isAutoCompactEnabled: true,
            totalTokens: 0,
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
        assert.equal(preflightRecord.apiProvider, "firstParty");
        assert.equal(preflightRecord.oauthEnvironmentSupplied, false);
        assert.equal(primaryRecords[0]?.endpoint, "https://proxy.example.test/anthropic");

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
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps unset custom endpoint behaviour unchanged", () =>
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
      assert.isUndefined(preflightRecord.endpoint);
      assert.equal(preflightRecord.oauthEnvironmentSupplied, true);
      assert.equal(preflightRecord.apiProvider, "firstParty");

      const primaryStart = JSON.parse(
        (yield* fs.readFileString(path.join(outputDir, "primary.jsonl"))).trim().split("\n")[0]!,
      ) as Record<string, unknown>;
      assert.isUndefined(primaryStart.endpoint);

      const invocations = (yield* fs.readFileString(logFile))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[] });
      const sdkCall = invocations.find((call) =>
        call.args.some((arg) => arg.startsWith("--setting-sources=")),
      );
      assert.isDefined(sdkCall);
      assert.include(sdkCall!.args, "--setting-sources=");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("records non-firstParty apiProvider in preflight.jsonl and fails closed", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-qual-gateway-" });
      const stubPath = path.join(root, "fake-claude");
      const logFile = path.join(root, "invocations.jsonl");
      const outputDir = path.join(root, "out");
      yield* fs.writeFileString(
        stubPath,
        buildFakeClaudeStub({
          nodeExecutable: process.execPath,
          logFile,
          authProvider: "gateway",
        }),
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
        },
      });
      assert.notEqual(res.exitCode, 0);
      const preflightRecord = JSON.parse(
        (yield* fs.readFileString(path.join(outputDir, "preflight.jsonl"))).trim(),
      ) as Record<string, unknown>;
      assert.equal(preflightRecord.endpoint, "https://proxy.example.test");
      assert.equal(preflightRecord.apiProvider, "gateway");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
