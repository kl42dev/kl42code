import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ClaudeSettings, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelSelection } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { makeProcessProbe, processProbeSource } from "../testUtils/processProbe.ts";
import {
  SYNTHETIC_CLAUDE_CAPABLE_MODEL,
  SYNTHETIC_CLAUDE_COLLIDING_ALIAS,
  SYNTHETIC_CLAUDE_MODEL_CATALOG,
  SYNTHETIC_CLAUDE_STANDARD_MODEL,
} from "../provider/ClaudeModelCatalog.testFixtures.ts";
import * as TextGeneration from "./TextGeneration.ts";
import { sanitizeThreadTitle } from "@t3tools/provider-core/server/textGenerationUtils";
import { generateClaudeRescueSummary, makeClaudeTextGeneration } from "./ClaudeTextGeneration.ts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const layerClaudeTextGenerationTest = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-claude-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

// The stub behaviour lives in Node so the same implementation runs on Windows,
// where a shebang file is not executable and would fall through to the real
// Claude CLI on PATH; `writeFakeCli` picks the launcher shape per host.
function makeFakeClaudeBinary(dir: string, lifecyclePort?: number) {
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const binDir = path.join(dir, "bin");
    const fixturePath = yield* path.fromFileUrl(
      new URL("./testing/ClaudeTextGeneration.fixture.mjs", import.meta.url),
    );
    const source = yield* fs.readFileString(fixturePath);
    writeFakeCli({
      directory: binDir,
      name: "claude",
      platform,
      source:
        lifecyclePort === undefined
          ? source
          : `process.on("SIGTERM", () => {}); ${processProbeSource(lifecyclePort)}`,
    });
    return binDir;
  });
}

function withFakeClaudeEnv<A, E, R>(
  input: {
    output: string;
    rejectsNoSessionPersistence?: boolean;
    lifecyclePort?: number;
    exitCode?: number;
    stderr?: string;
    argsMustContain?: string;
    expectedTools?: string;
    argsMustNotContain?: string;
    stdinMustContain?: string;
    imageRejection?: string;
    imageAttemptLog?: string;
    configDirMustBe?: string;
    cwdMustNotBe?: string;
    claudeConfig?: Partial<typeof ClaudeSettings.Encoded>;
  },
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-text-" });
    const binDir = yield* makeFakeClaudeBinary(tempDir, input.lifecyclePort);
    const pathDelimiter = (yield* HostProcess.isWindows) ? ";" : ":";
    const hostEnv = yield* HostProcess.Environment;
    const fakeClaudeEnv: Record<string, string | undefined> = {
      T3_FAKE_CLAUDE_OUTPUT: input.output,
      T3_FAKE_CLAUDE_REJECTS_NO_SESSION_PERSISTENCE: input.rejectsNoSessionPersistence
        ? "1"
        : undefined,
      T3_FAKE_CLAUDE_EXIT_CODE: input.exitCode === undefined ? undefined : String(input.exitCode),
      T3_FAKE_CLAUDE_STDERR: input.stderr,
      T3_FAKE_CLAUDE_EXPECTED_TOOLS: input.expectedTools,
      T3_FAKE_CLAUDE_ARGS_MUST_CONTAIN: input.argsMustContain,
      T3_FAKE_CLAUDE_ARGS_MUST_NOT_CONTAIN: input.argsMustNotContain,
      T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN: input.stdinMustContain,
      T3_FAKE_CLAUDE_IMAGE_REJECTION: input.imageRejection,
      T3_FAKE_CLAUDE_IMAGE_ATTEMPT_LOG: input.imageAttemptLog,
      T3_FAKE_CLAUDE_CWD_MUST_NOT_BE: input.cwdMustNotBe,
      T3_FAKE_CLAUDE_CONFIG_DIR_MUST_BE: input.configDirMustBe,
    };
    const environment: NodeJS.ProcessEnv = {
      ...Object.fromEntries(
        Object.entries(hostEnv).filter(([name]) => !name.startsWith("T3_FAKE_CLAUDE_")),
      ),
      ...Object.fromEntries(
        Object.entries(fakeClaudeEnv).filter(([, value]) => value !== undefined),
      ),
      PATH: `${binDir}${pathDelimiter}${hostEnv.PATH ?? ""}`,
    };

    const config = decodeClaudeSettings(input.claudeConfig ?? {});
    const textGeneration = yield* makeClaudeTextGeneration(
      config,
      environment,
      Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
    );
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

it.layer(layerClaudeTextGenerationTest)("ClaudeTextGeneration", (it) => {
  it.effect("setup keeps tools and MCP disabled without disabling structured output", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            steps: [],
            envCandidates: [],
            questions: [],
            integrationNotes: [],
            warnings: [],
          },
        }),
        argsMustContain:
          '--tools  --setting-sources  --mcp-config {"mcpServers":{}} --disable-slash-commands',
        argsMustNotContain: "--disallowedTools *",
      },
      (generation) =>
        generation.generateProjectSetup!({
          cwd: process.cwd(),
          prompt: "metadata only",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
          },
        }),
    ),
  );

  it.effect("loads only user settings when generating review guides", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { stops: [] } }),
        argsMustContain: "--setting-sources user",
        expectedTools: "Read,Grep,Glob,Bash",
      },
      (textGeneration) =>
        textGeneration.generateReviewGuide({
          cwd: process.cwd(),
          number: 12,
          title: "Review a change",
          description: "",
          baseBranch: "main",
          baseCommit: "base",
          settledReview: "",
          modelSelection: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            SYNTHETIC_CLAUDE_CAPABLE_MODEL,
          ),
        }),
    ),
  );

  it.effect(
    "keeps canonical built-in capabilities when a custom model collides with its alias",
    () =>
      withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title: "Improve orchestration flow",
              body: "Body",
            },
          }),
          argsMustContain: `--model ${SYNTHETIC_CLAUDE_CAPABLE_MODEL}[expanded] --effort max --settings {"disableAllHooks":true,"fastMode":true}`,
          claudeConfig: { customModels: [SYNTHETIC_CLAUDE_COLLIDING_ALIAS] },
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generatePrContent({
              cwd: process.cwd(),
              baseBranch: "main",
              headBranch: "feature/claude-effect",
              commitSummary: "Improve orchestration",
              diffSummary: "1 file changed",
              diffPatch: "diff --git a/README.md b/README.md",
              modelSelection: {
                ...createModelSelection(
                  ProviderInstanceId.make("claudeAgent"),
                  SYNTHETIC_CLAUDE_CAPABLE_MODEL,
                  [
                    { id: "effort", value: "max" },
                    { id: "fastMode", value: true },
                  ],
                ),
              },
            });

            expect(generated.title).toBe("Improve orchestration flow");
          }),
      ),
  );

  it.effect(
    "generates thread titles outside the project with tools, skills, and hooks disabled",
    () =>
      withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title:
                '  "Reconnect failures after restart because the session state does not recover"  ',
            },
          }),
          cwdMustNotBe: process.cwd(),
          stdinMustContain: "/call-script",
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "/call-script",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe(
              sanitizeThreadTitle(
                '"Reconnect failures after restart because the session state does not recover"',
              ),
            );
          }),
      ),
  );

  it.effect("sends thread title instructions to the provider prompt", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { title: "Reconnect failures" } }),
        stdinMustContain: "Title instructions from the user:\nUse two to four words.",
      },
      (textGeneration) =>
        textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "Investigate reconnect failures",
          instructions: "Use two to four words.",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
          },
        }),
    ),
  );

  it.effect("sends image attachments to Claude, not only their metadata", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { branch: "fix/login-button" } }),
        stdinMustContain: Buffer.from("hello").toString("base64"),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { attachmentsDir } = yield* ServerConfig.ServerConfig;
          const attachmentId = "thread-1-claude-attachment";
          const imagePath = path.join(attachmentsDir, `${attachmentId}.png`);
          yield* fs.makeDirectory(attachmentsDir, { recursive: true });
          yield* fs.writeFile(imagePath, Buffer.from("hello"));

          yield* textGeneration
            .generateBranchName({
              cwd: process.cwd(),
              message: "fix this",
              attachments: [
                {
                  type: "image",
                  id: attachmentId,
                  name: "screen.png",
                  mimeType: "image/png",
                  sizeBytes: 5,
                },
              ],
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            })
            .pipe(Effect.ensuring(fs.remove(imagePath).pipe(Effect.ignore)));
        }),
    ),
  );

  it.effect.each([
    // A model that cannot take images is remembered, so later calls go straight to text only.
    { rejection: "Image inputs are not supported by this model", imageAttempts: 1 },
    // A rejection of this request's images says nothing about the model.
    {
      rejection:
        "At least one of the image dimensions exceed max allowed size for many-image requests: 2000 pixels",
      imageAttempts: 2,
    },
  ])("still generates text when images are rejected: $rejection", ({ rejection, imageAttempts }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const logDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-claude-image-log-" });
      const imageAttemptLog = path.join(logDir, "image-attempts.log");
      return yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({ structured_output: { branch: "fix/login-button" } }),
          imageRejection: rejection,
          imageAttemptLog,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const { attachmentsDir } = yield* ServerConfig.ServerConfig;
            const attachmentId = "thread-1-claude-text-only-attachment";
            const imagePath = path.join(attachmentsDir, `${attachmentId}.png`);
            yield* fs.makeDirectory(attachmentsDir, { recursive: true });
            yield* fs.writeFile(imagePath, Buffer.from("hello"));
            const generate = textGeneration.generateBranchName({
              cwd: process.cwd(),
              message: "fix this",
              attachments: [
                {
                  type: "image",
                  id: attachmentId,
                  name: "screen.png",
                  mimeType: "image/png",
                  sizeBytes: 5,
                },
              ],
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            const [first, second] = yield* Effect.all([generate, generate]).pipe(
              Effect.ensuring(fs.remove(imagePath).pipe(Effect.ignore)),
            );

            expect(first.branch).toBe("fix/login-button");
            expect(second.branch).toBe("fix/login-button");
            const attempts = yield* fs.readFileString(imageAttemptLog);
            expect(attempts.trim().split("\n")).toHaveLength(imageAttempts);
          }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("runs Claude text generation with the configured CLAUDE_CONFIG_DIR", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const claudeConfigDir = path.join(process.cwd(), ".claude-work-test");
      return yield* withFakeClaudeEnv(
        {
          output: JSON.stringify({
            structured_output: {
              title: "Use Claude home",
            },
          }),
          configDirMustBe: claudeConfigDir,
          claudeConfig: { homePath: claudeConfigDir },
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const generated = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "thread title",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            });

            expect(generated.title).toBe(sanitizeThreadTitle("Use Claude home"));
          }),
      );
    }),
  );

  it.effect("passes --settings from the instance launch args to Claude text generation", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({
          structured_output: {
            title: "Use instance settings",
          },
        }),
        argsMustContain: `"env":{"ANTHROPIC_VERTEX_PROJECT_ID":"vertex-project-a"}`,
        claudeConfig: {
          launchArgs: `--settings '{"env":{"ANTHROPIC_VERTEX_PROJECT_ID":"vertex-project-a"}}'`,
        },
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "thread title",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.title).toBe(sanitizeThreadTitle("Use instance settings"));
        }),
    ),
  );

  it.effect("retries without --no-session-persistence when the Claude CLI rejects it", () =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify({ structured_output: { title: "Reconnect failures" } }),
        rejectsNoSessionPersistence: true,
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Investigate reconnect failures",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.title).toBe("Reconnect failures");
        }),
    ),
  );

  it.effect.each([
    { verbose: false, label: "normal" },
    { verbose: true, label: "verbose" },
  ])("unwraps a JSON title in $label Claude output", ({ verbose }) => {
    const result = {
      type: "result",
      structured_output: { title: '{"title": "Refresh ev-stg APP ASG instances"}' },
    };
    return withFakeClaudeEnv(
      { output: JSON.stringify(verbose ? [result] : result) },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Refresh ev-stg APP ASG instances",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.title).toBe("Refresh ev-stg APP ASG instances");
        }),
    );
  });

  it.effect.each([
    { previousTitle: undefined, label: "generating" },
    { previousTitle: "Old thread title", label: "regenerating" },
  ])("reads the result from verbose Claude output when $label a title", ({ previousTitle }) =>
    withFakeClaudeEnv(
      {
        output: JSON.stringify([
          { type: "system", subtype: "init" },
          { type: "assistant", message: { content: [] } },
          { type: "user", message: { content: [] } },
          { type: "rate_limit_event" },
          {
            type: "result",
            subtype: "success",
            result: '{"title":"Refresh ev-stg APP ASG Instances"}',
            structured_output: { title: "Refresh ev-stg APP ASG Instances" },
          },
        ]),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const generated = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Refresh ev-stg APP ASG instances",
            previousTitle,
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          });

          expect(generated.title).toBe("Refresh ev-stg APP ASG Instances");
        }),
    ),
  );

  it.effect.each([
    ["empty message array", []],
    ["missing result", [{ type: "assistant", structured_output: { title: "Not a result" } }]],
    ["invalid title", [{ type: "result", structured_output: { title: 42 } }]],
    [
      "final result without structured output",
      [
        { type: "result", structured_output: { title: "Earlier result" } },
        { type: "result", subtype: "error_max_structured_output_retries" },
      ],
    ],
  ] as const)("rejects verbose Claude output with %s", ([, output]) =>
    withFakeClaudeEnv({ output: JSON.stringify(output) }, (textGeneration) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Name this thread",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          }),
        );

        expect(error._tag).toBe("TextGenerationError");
      }),
    ),
  );

  const apiError = "API Error: 400 Model blocked by guardrail: 4 endpoints excluded";
  const wrapperNotice = "Using the OpenRouter credential from the global credential file.";
  const structuredOutputError = "Failed to provide valid structured output after 5 attempts";
  const structuredOutputFailure = {
    type: "result",
    subtype: "error_max_structured_output_retries",
    is_error: true,
    errors: [structuredOutputError],
  };
  it.effect.each([
    [
      "the errors list of a result with no result text",
      JSON.stringify(structuredOutputFailure),
      structuredOutputError,
    ],
    [
      "the errors list from verbose output",
      JSON.stringify([{ type: "system", subtype: "init" }, structuredOutputFailure]),
      structuredOutputError,
    ],
    [
      "the errors list without CLI telemetry",
      JSON.stringify({
        ...structuredOutputFailure,
        subtype: "error_during_execution",
        errors: ["[ede_diagnostic] result_type=user last_content_type=n/a", apiError],
      }),
      apiError,
    ],
    [
      "the stdout error over a stderr notice",
      JSON.stringify({ is_error: true, api_error_status: 400, result: apiError }),
      apiError,
    ],
    [
      "the verbose stdout error over a stderr notice",
      JSON.stringify([
        { type: "system", subtype: "init" },
        { type: "result", is_error: true, result: apiError },
        { type: "result", is_error: true, result: " " },
      ]),
      apiError,
    ],
    ["stderr when stdout has no error", "not json", wrapperNotice],
    [
      "a stdout error naming --no-session-persistence without retrying",
      JSON.stringify({
        is_error: true,
        result: "error: unknown option '--no-session-persistence'",
      }),
      "error: unknown option '--no-session-persistence'",
    ],
  ] as const)("reports %s when the Claude CLI fails", ([, output, expected]) =>
    withFakeClaudeEnv({ output, stderr: wrapperNotice, exitCode: 1 }, (textGeneration) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Name this thread",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
            },
          }),
        );

        expect(error.detail).toBe(`Claude CLI command failed: ${expected}`);
      }),
    ),
  );

  it.effect("does not report the raw result JSON when a failed run writes nothing to stderr", () =>
    withFakeClaudeEnv(
      { output: JSON.stringify(structuredOutputFailure), exitCode: 1 },
      (textGeneration) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(
            textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Name this thread",
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: SYNTHETIC_CLAUDE_STANDARD_MODEL,
              },
            }),
          );

          expect(error.detail).toBe(`Claude CLI command failed: ${structuredOutputError}`);
        }),
    ),
  );
});

it.layer(layerClaudeTextGenerationTest)("Claude rescue generation", (it) => {
  it.effect.each([
    ["valid", { type: "accepted", text: "Summary" }],
    ["tool", { type: "accepted" }],
    ["old-binary", { type: "unknown" }],
    ["init-tools", { type: "unknown" }],
    ["init-mcp", { type: "unknown" }],
    ["init-slash-commands", { type: "unknown" }],
    ["init-plugins", { type: "unknown" }],
    ["init-skills", { type: "unknown" }],
    ["init-model-mismatch", { type: "unknown" }],
    ["assistant-model-mismatch", { type: "accepted" }],
    ["output-limit-before-assistant", { type: "unknown" }],
    ["output-limit-combined", { type: "unknown" }],
  ] as const)("runs one isolated process for %s", ([scenario, expectedReply]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-rescue-test-" });
      const invocationLog = path.join(root, "invocations");
      const binaryPath = writeFakeCli({
        directory: path.join(root, "bin"),
        name: "claude",
        source: `
            import { appendFileSync, readdirSync } from "node:fs";
            import assert from "node:assert/strict";
            appendFileSync(${JSON.stringify(invocationLog)}, "invoked\\n");
            const args = process.argv.slice(2);
            const expected = {
              "--model": "claude-fixture",
              "--tools": "",
              "--setting-sources": "",
              "--mcp-config": '{"mcpServers":{}}',
              "--input-format": "text",
              "--output-format": "stream-json",
            };
            for (const [flag, value] of Object.entries(expected)) {
              assert.equal(args[args.indexOf(flag) + 1], value);
            }
            for (const flag of ["--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]) {
              assert.ok(args.includes(flag));
            }
            assert.ok(!args.includes("--json-schema"));
            assert.ok(!args.includes("--resume"));
            assert.deepEqual(readdirSync(process.cwd()), []);
            assert.deepEqual(readdirSync(process.env.CLAUDE_CONFIG_DIR), []);
            assert.notEqual(process.cwd(), process.env.HOME);
            assert.equal(process.env.T3_MCP_TOKEN, undefined);
            let stdin = "";
            for await (const chunk of process.stdin) stdin += chunk;
            assert.equal(stdin, "Synthetic accepted history.");
            const scenario = ${JSON.stringify(scenario)};
            if (scenario === "old-binary") {
              process.stderr.write("error: unknown option '--no-session-persistence'");
              process.exit(1);
            }
            if (scenario === "output-limit-before-assistant") {
              process.stderr.write("E".repeat(33_000));
              process.exit(0);
            }
            if (scenario === "output-limit-combined") {
              process.stderr.write("E".repeat(17_000));
            }
            const write = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
            write({
              type: "system",
              subtype: "init",
              model: scenario === "init-model-mismatch" ? "substituted-model" : "claude-fixture",
              tools: scenario === "init-tools" ? ["Read"] : [],
              mcp_servers: scenario === "init-mcp" ? [{ name: "corp" }] : [],
              ...(scenario === "init-slash-commands" ? { slash_commands: ["/help"] } : {}),
              ...(scenario === "init-plugins" ? { plugins: ["ext"] } : {}),
              ...(scenario === "init-skills" ? { skills: ["skill"] } : {}),
              ...(scenario === "output-limit-combined" ? { padding: "P".repeat(17_000) } : {}),
            });
            write({
              type: "assistant",
              message: {
                model: scenario === "assistant-model-mismatch" ? "substituted-model" : "claude-fixture",
                content: scenario === "tool" ? [{ type: "tool_use", name: "shell" }] : [{ type: "text", text: "Summary" }],
              },
            });
            write({
              type: "result",
              subtype: "success",
              is_error: false,
              result: "Summary",
            });
          `,
      });
      const hostEnv = yield* HostProcess.Environment;
      const reply = yield* generateClaudeRescueSummary({
        binaryPath,
        model: "claude-fixture",
        environment: { PATH: hostEnv.PATH, SystemRoot: hostEnv.SystemRoot },
        maxOutputTokens: 1_024,
        maxInputBytes: 6_144,
        managedSettingsCompatible: true,
        prompt: "Synthetic accepted history.",
      });
      expect(reply).toEqual(expectedReply);
      expect(yield* fs.readFileString(invocationLog)).toBe("invoked\n");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses before spawn when managed settings are incompatible or managed-mcp.json exists",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const hostEnv = yield* HostProcess.Environment;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-rescue-guard-" });
        const invocationLog = path.join(root, "invocations");
        const binaryPath = writeFakeCli({
          directory: path.join(root, "bin"),
          name: "claude",
          source: `
            import { appendFileSync } from "node:fs";
            appendFileSync(${JSON.stringify(invocationLog)}, "invoked\\n");
          `,
        });
        const baseInput = {
          binaryPath,
          model: "claude-fixture",
          environment: { PATH: hostEnv.PATH, SystemRoot: hostEnv.SystemRoot },
          maxOutputTokens: 1_024,
          maxInputBytes: 6_144,
          prompt: "Synthetic accepted history.",
        };

        expect(
          yield* generateClaudeRescueSummary({ ...baseInput, managedSettingsCompatible: false }),
        ).toEqual({
          type: "refused",
          reason: "pre-issue-refused",
          transfer: "not-sent",
        });
        expect(yield* fs.exists(invocationLog)).toBe(false);

        const managedMcpPath =
          platform === "darwin"
            ? "/Library/Application Support/ClaudeCode/managed-mcp.json"
            : platform === "win32"
              ? "C:\\Program Files\\ClaudeCode\\managed-mcp.json"
              : "/etc/claude-code/managed-mcp.json";
        const withManagedMcp = FileSystem.FileSystem.of({
          ...fs,
          exists: (targetPath) =>
            targetPath === managedMcpPath ? Effect.succeed(true) : fs.exists(targetPath),
        });
        expect(
          yield* generateClaudeRescueSummary({
            ...baseInput,
            managedSettingsCompatible: true,
          }).pipe(Effect.provideService(FileSystem.FileSystem, withManagedMcp)),
        ).toEqual({
          type: "refused",
          reason: "pre-issue-refused",
          transfer: "not-sent",
        });
        expect(yield* fs.exists(invocationLog)).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect("kills the rescue child process and removes temp directories on interruption", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hostEnv = yield* HostProcess.Environment;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-rescue-stop-" });
      const dirsFile = path.join(root, "dirs.json");
      const probe = yield* makeProcessProbe;
      const binaryPath = writeFakeCli({
        directory: path.join(root, "bin"),
        name: "claude",
        source: `
          import { writeFileSync } from "node:fs";
          writeFileSync(
            ${JSON.stringify(dirsFile)},
            JSON.stringify({
              cwd: process.cwd(),
              home: process.env.HOME,
              config: process.env.CLAUDE_CONFIG_DIR,
            }),
          );
          ${processProbeSource(probe.port)}
          setInterval(() => {}, 60_000);
        `,
      });
      const fiber = yield* generateClaudeRescueSummary({
        binaryPath,
        model: "claude-fixture",
        environment: { PATH: hostEnv.PATH, SystemRoot: hostEnv.SystemRoot },
        maxOutputTokens: 1_024,
        maxInputBytes: 6_144,
        managedSettingsCompatible: true,
        prompt: "Synthetic accepted history.",
      }).pipe(Effect.forkChild);
      yield* probe.started;
      yield* Fiber.interrupt(fiber);
      yield* probe.exited;
      const dirs = JSON.parse(yield* fs.readFileString(dirsFile)) as {
        cwd: string;
        home: string;
        config: string;
      };
      expect(yield* fs.exists(dirs.cwd)).toBe(false);
      expect(yield* fs.exists(dirs.home)).toBe(false);
      expect(yield* fs.exists(dirs.config)).toBe(false);
    }).pipe(Effect.scoped),
  );
});
