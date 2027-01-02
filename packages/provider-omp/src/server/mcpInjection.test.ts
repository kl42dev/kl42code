import { OrchestrationV2UserInputQuestion } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { T3_MCP_BEARER_ENV, T3_MCP_USER_SERVERS_ENV } from "./mcpExtensionSource.ts";
import {
  buildOmpRpcLaunch,
  materializeOmpContextPolicy,
  resolveOmpLaunchArgs,
} from "./mcpInjection.ts";

it.each([
  "--restore",
  "--from-claude",
  "--from-codex",
  "--goal",
  "--alias",
  "--cwd",
  "--resume",
  "--continue",
])("reserves native startup lifecycle argument %s in both forms", (flag) => {
  expect(resolveOmpLaunchArgs(`${flag} /fixture/session.jsonl`).ok).toBe(false);
  expect(resolveOmpLaunchArgs(`${flag}=/fixture/session.jsonl`).ok).toBe(false);
});

it.each(["--plugin-dir", "--config", "--skills"])(
  "normalizes repeatable native option %s and rejects missing values",
  (flag) => {
    expect(resolveOmpLaunchArgs(`${flag}=/fixture/a ${flag}=/fixture/b`)).toEqual({
      ok: true,
      args: [flag, "/fixture/a", flag, "/fixture/b"],
    });
    expect(resolveOmpLaunchArgs(flag).ok).toBe(false);
  },
);

it("scopes verified Library roots to each launch and keeps native inputs and restriction precedence", () => {
  const base = {
    launchArgs: [
      "--plugin-dir",
      "/native/plugin",
      "--config",
      "/native/config",
      "--extension",
      "/native/extension",
    ],
    environment: { T3CODE_OMP_FORM_BRIDGE: "inherited" },
    mcpSession: undefined,
    extensionPath: undefined,
  };
  const first = buildOmpRpcLaunch({
    ...base,
    library: { harness: "omp", pluginDirs: ["/verified/r1", "/verified/r2"] },
  });
  const parallel = buildOmpRpcLaunch({
    ...base,
    library: { harness: "omp", pluginDirs: ["/verified/r3"] },
    sessionPath: "/fixture/session.jsonl",
  });
  expect(first.args).toEqual([
    "--mode",
    "rpc-ui",
    ...base.launchArgs,
    "--plugin-dir",
    "/verified/r1",
    "--plugin-dir",
    "/verified/r2",
    "--no-title",
    "--no-lsp",
  ]);
  expect(parallel.args).toContain("/verified/r3");
  expect(parallel.args).not.toContain("/verified/r1");
  expect(parallel.args).toContain("--resume");
  const fork = buildOmpRpcLaunch({
    ...base,
    library: { harness: "omp", pluginDirs: ["/verified/r1"] },
    disableExtensions: true,
    disableTools: true,
  });
  expect(fork.args).not.toContain("/verified/r1");
  expect(fork.args).not.toContain("/native/plugin");
  expect(fork.args.slice(-2)).toEqual(["--no-extensions", "--no-tools"]);
  expect(first.env.T3CODE_OMP_FORM_BRIDGE).toBe(
    Object.hasOwn(OrchestrationV2UserInputQuestion.fields, "formField") ? "1" : undefined,
  );
  expect(buildOmpRpcLaunch(base).args).not.toContain("/verified/r1");
});

it.effect("removes the private read-only policy overlay when launch fails", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const path = yield* Path.Path;
    const scratch = yield* fs.makeTempDirectoryScoped();
    const launchFailure = yield* Effect.scoped(
      Effect.gen(function* () {
        const overlay = yield* materializeOmpContextPolicy(path.join(scratch, "policy"), {
          thresholdTokens: 40_000,
        });
        if (platform !== "win32") expect((yield* fs.stat(overlay)).mode & 0o777).toBe(0o400);
        return yield* Effect.fail(overlay);
      }),
    ).pipe(Effect.flip);
    if (typeof launchFailure !== "string") return yield* launchFailure;
    expect(yield* fs.exists(launchFailure)).toBe(false);
    expect(yield* fs.readDirectory(scratch)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "avoids setting the read-only mode bit on win32 so scoped cleanup can delete overlays",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scratch = yield* fs.makeTempDirectoryScoped();
      const overlay = yield* materializeOmpContextPolicy(path.join(scratch, "policy"), {
        thresholdTokens: 40_000,
      }).pipe(Effect.provideService(HostProcess.Platform, "win32"));
      expect((yield* fs.stat(overlay)).mode & 0o200).toBe(0o200);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["symlinked parent", "existing directory"] as const)(
  "refuses to create an OMP policy overlay (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const existing = path.join(stateDir, "existing");
      yield* fs.makeDirectory(existing);
      const existingFile = path.join(existing, "config.yml");
      yield* fs.writeFileString(existingFile, "leave this file");

      let directory = existing;
      if (scenario === "symlinked parent") {
        const link = path.join(stateDir, "linked-state");
        yield* fs.symlink(existing, link);
        directory = path.join(link, "new-policy");
      }

      const result = yield* materializeOmpContextPolicy(directory, {
        thresholdTokens: 40_000,
      }).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      expect(yield* fs.readDirectory(existing)).toEqual(["config.yml"]);
      expect(yield* fs.readFileString(existingFile)).toBe("leave this file");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["extra file", "replacement config", "replacement directory"] as const)(
  "limits OMP policy overlay teardown (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const directory = path.join(stateDir, "policy");
      const { overlayPath, keptPath } = yield* Effect.scoped(
        Effect.gen(function* () {
          const overlayPath = yield* materializeOmpContextPolicy(directory, {
            thresholdTokens: 40_000,
          });
          const createdDirectory = path.dirname(overlayPath);
          if (scenario === "replacement directory") {
            yield* fs.rename(createdDirectory, path.join(stateDir, "original-policy"));
            yield* fs.makeDirectory(createdDirectory);
            return { overlayPath, keptPath: createdDirectory };
          }
          if (scenario === "replacement config") {
            yield* fs.rename(overlayPath, path.join(stateDir, "original.yml"));
          }
          const keptPath =
            scenario === "extra file" ? path.join(createdDirectory, "keep.txt") : overlayPath;
          yield* fs.writeFileString(keptPath, "leave this file");
          return { overlayPath, keptPath };
        }),
      );

      expect(yield* fs.exists(keptPath)).toBe(true);
      if (scenario === "replacement directory") {
        expect(yield* fs.readDirectory(keptPath)).toEqual([]);
      } else {
        expect(yield* fs.readFileString(keptPath)).toBe("leave this file");
      }
      expect(yield* fs.exists(overlayPath)).toBe(scenario === "replacement config");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("gives the extension servers from settings as T3 addresses reached with the T3 bearer", () => {
  const launch = buildOmpRpcLaunch({
    launchArgs: [],
    environment: { [T3_MCP_USER_SERVERS_ENV]: "inherited" },
    extensionPath: "/tmp/cache/omp-t3-mcp-extension.ts",
    mcpSession: {
      environmentId: EnvironmentId.make("environment-omp"),
      threadId: ThreadId.make("thread-omp"),
      providerSessionId: "mcp-session-omp",
      providerInstanceId: ProviderInstanceId.make("omp"),
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: "Bearer secret-omp-token",
      browserToolsAvailable: true,
      userMcp: {
        fingerprint: "f",
        servers: [
          {
            name: "docs",
            url: "http://127.0.0.1:43123/mcp/up/docs",
            authorizationHeader: "Bearer secret-omp-token",
          },
        ],
      },
    },
  });
  expect(launch.env[T3_MCP_BEARER_ENV]).toBe("secret-omp-token");
  expect(launch.env[T3_MCP_USER_SERVERS_ENV]).toBe(
    JSON.stringify([{ name: "docs", url: "http://127.0.0.1:43123/mcp/up/docs" }]),
  );
  expect(
    buildOmpRpcLaunch({
      launchArgs: [],
      environment: { [T3_MCP_USER_SERVERS_ENV]: "inherited" },
      extensionPath: undefined,
      mcpSession: undefined,
    }).env[T3_MCP_USER_SERVERS_ENV],
  ).toBeUndefined();
});
