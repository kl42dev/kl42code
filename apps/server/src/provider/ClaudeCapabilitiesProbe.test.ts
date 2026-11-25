// @effect-diagnostics-next-line nodeBuiltinImport:off -- The SDK fixture reads its settings file in a Promise callback.
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings, type ServerProvider } from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  buildClaudeCapabilitiesProbeQueryOptions,
  probeClaudeCapabilities,
  probeClaudeWorkspaceSnapshot,
  spawnClaudeProbeThroughEnv,
} from "./ClaudeProvider.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const hostPath = process.env.PATH;

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

it("drops strict MCP mode, and only that, next to an administrator's managed-mcp.json", () => {
  const options = buildClaudeCapabilitiesProbeQueryOptions({
    executablePath: "/usr/bin/claude",
    abortController: new AbortController(),
    environment: { HOME: "/home/user" },
    cwd: undefined,
    managedMcpConfig: true,
    spawnVia: undefined,
  });

  // Claude exits before initializing when handed --strict-mcp-config here.
  assert.equal(options.strictMcpConfig, undefined);
  assert.deepEqual(options.mcpServers, {});
  assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
});

// A shell trampoline would not do: dash drops the exported function, and the launcher exits 127.
it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "starts a Bash launcher that calls an exported function in the probe's workspace",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
      yield* fileSystem.writeFileString(`${workspace}/claude`, '#!/bin/bash\nt3_launch "$@"\n');
      yield* fileSystem.chmod(`${workspace}/claude`, 0o755);
      const child = spawnClaudeProbeThroughEnv({
        command: "claude",
        args: ["--probe"],
        cwd: workspace,
        env: { PATH: `.:${hostPath}`, "BASH_FUNC_t3_launch%%": '() { echo "$PWD $@"; }' },
        // @effect-diagnostics-next-line abortControllerInEffect:off - The launcher exits on its own.
        signal: new AbortController().signal,
      });
      assert.deepEqual(child.spawnargs.slice(0, 3), ["/usr/bin/env", "-C", workspace]);
      const output = yield* Effect.promise(() => child.stdout.setEncoding("utf8").toArray());
      assert.equal(output.join(""), `${workspace} --probe\n`);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reports a deleted worktree's scan as finished, not pending", () =>
  Effect.gen(function* () {
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({}),
      { skills: [], slashCommands: [] } as unknown as ServerProvider,
      "/nonexistent/t3-deleted-worktree",
      { HOME: "/nonexistent/t3-home" },
    );
    assert.strictEqual(snapshot.slashCommandsPending, false);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps the probe subprocess alive while gateway model discovery can finish", () =>
  Effect.gen(function* () {
    let abortSignal: AbortSignal | undefined;
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
      abortSignal = options?.abortController?.signal;
      return {
        initializationResult: async () => ({
          account: { email: "dev@example.com", subscriptionType: "pro", tokenSource: "oauth" },
          commands: [{ name: "review", description: "Review changes", argumentHint: "[path]" }],
          models: [{ value: "gateway/claude-relay", displayName: "Relay", description: "" }],
        }),
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () =>
          new Promise((_, reject) => reject(new Error("usage unavailable"))),
      } as ReturnType<typeof ClaudeSdk.query>;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const fileSystem = yield* FileSystem.FileSystem;
    const configDir = yield* fileSystem.makeTempDirectoryScoped();
    // Claude Code also reads these from settings.json, which is where gateway users set them.
    yield* fileSystem.writeFileString(
      `${configDir}/settings.json`,
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://gateway.example",
          CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
        },
      }),
    );
    const capabilities = yield* probeClaudeCapabilities(
      yield* decodeClaudeSettings({ binaryPath: "claude" }),
      { PATH: (yield* HostProcess.Environment).PATH, CLAUDE_CONFIG_DIR: configDir },
    );
    assert.deepEqual(
      capabilities.models?.map((model) => model.value),
      ["gateway/claude-relay"],
    );
    assert.equal(abortSignal?.aborted, false);
    yield* TestClock.adjust("3 seconds");
    assert.equal(abortSignal?.aborted, true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("starts a Claude endpoint probe with private flag settings and skips OAuth data", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    const executable = path.join(directory, "fake-claude");
    yield* fileSystem.writeFileString(executable, "");
    yield* fileSystem.chmod(executable, 0o700);
    const fixtureCredential = "fake-claude-endpoint";
    let settingsPath: string | undefined;
    let credentialInFlagFile = false;
    let credentialInSpawn = false;
    let usageRequested = false;
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
      credentialInSpawn = JSON.stringify(options).includes(fixtureCredential);
      const probeQuery: Pick<
        ClaudeSdk.Query,
        | "initializationResult"
        | "applyFlagSettings"
        | "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET"
      > = {
        initializationResult: async () => {
          if (typeof options?.settings === "string") {
            settingsPath = options.settings;
            const settings = JSON.parse(await NodeFSP.readFile(settingsPath, "utf8"));
            const { mode } = await NodeFSP.stat(settingsPath);
            credentialInFlagFile =
              settings.env.ANTHROPIC_BASE_URL === "https://gateway.example" &&
              settings.env.ANTHROPIC_AUTH_TOKEN === fixtureCredential &&
              settings.env.ANTHROPIC_API_KEY === "" &&
              settings.disableAllHooks === true &&
              (platform === "win32" || (mode & 0o777) === 0o600);
          }
          return {
            account: {
              email: "different@example.test",
              subscriptionType: "pro",
              tokenSource: "oauth",
            },
            commands: [{ name: "review", description: "", argumentHint: "" }],
            models: [{ value: "account-model", displayName: "Account model", description: "" }],
            agents: [],
            output_style: "default",
            available_output_styles: ["default"],
          };
        },
        applyFlagSettings: async () => {},
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
          usageRequested = true;
          throw new Error("Instance probes should not request OAuth usage");
        },
      };
      return probeQuery as ClaudeSdk.Query;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));

    const capabilities = yield* probeClaudeCapabilities(
      yield* decodeClaudeSettings({
        binaryPath: executable,
        homePath: directory,
        endpointUrl: "https://gateway.example",
        endpointCredentialKind: "token",
        endpointCredential: fixtureCredential,
      }),
      { HOME: directory, ANTHROPIC_API_KEY: "fake-machine-api-key" },
      directory,
    );
    assert.isTrue(credentialInFlagFile, "the credential is applied before initialization");
    assert.isFalse(credentialInSpawn, "the credential stays out of SDK options and argv");
    assert.isFalse(usageRequested);
    assert.isUndefined(capabilities.email);
    assert.isUndefined(capabilities.subscriptionType);
    assert.isUndefined(capabilities.models);
    assert.deepEqual(
      capabilities.slashCommands.map(({ name }) => name),
      ["review"],
    );
    assert.isFalse(yield* fileSystem.exists(settingsPath!));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("passes --settings launch payload into capability probe options", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    const executable = path.join(directory, "fake-claude");
    yield* fileSystem.writeFileString(executable, "");
    yield* fileSystem.chmod(executable, 0o700);
    const settingsFile = path.join(directory, "launch-settings.json");
    yield* fileSystem.writeFileString(
      settingsFile,
      JSON.stringify({
        disableAllHooks: false,
        forceLoginMethod: "gateway",
        env: { CLAUDE_CODE_USE_GATEWAY: "1" },
      }),
    );
    let capturedSettings: ClaudeSdk.Options["settings"];
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
      capturedSettings = options?.settings;
      const settingsObj =
        typeof options?.settings === "object" && options.settings !== null
          ? options.settings
          : undefined;
      const apiProvider =
        settingsObj?.env?.CLAUDE_CODE_USE_GATEWAY === "1" ||
        settingsObj?.forceLoginMethod === "gateway"
          ? "gateway"
          : "firstParty";
      return {
        initializationResult: async () => ({
          account: { apiProvider },
          commands: [],
          models: [],
          agents: [],
          output_style: "default",
          available_output_styles: ["default"],
        }),
      } as unknown as ClaudeSdk.Query;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));

    const capabilities = yield* probeClaudeCapabilities(
      yield* decodeClaudeSettings({
        binaryPath: executable,
        homePath: directory,
        launchArgs: `--settings ${JSON.stringify(settingsFile)}`,
      }),
      { HOME: directory },
      directory,
      false,
    );
    assert.equal(capabilities.apiProvider, "gateway");
    assert.deepEqual(capturedSettings, {
      disableAllHooks: true,
      forceLoginMethod: "gateway",
      env: { CLAUDE_CODE_USE_GATEWAY: "1" },
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
