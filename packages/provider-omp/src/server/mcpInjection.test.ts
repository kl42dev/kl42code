import { OrchestrationV2UserInputQuestion } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  buildOmpRpcLaunch,
  materializeOmpContextPolicy,
  resolveOmpLaunchArgs,
  sweepStaleOmpContextPolicyOverlays,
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
  const probe = buildOmpRpcLaunch({
    ...base,
    library: { harness: "omp", pluginDirs: ["/verified/r1"] },
    ephemeral: true,
    headless: true,
    disableExtensions: true,
    disableTools: true,
  });
  expect(probe.args.slice(0, 4)).toEqual(["--mode", "rpc", "--no-ui", "--no-session"]);
  expect(probe.args).not.toContain("/verified/r1");
  expect(probe.args).not.toContain("/native/extension");
  expect(probe.args).not.toContain("/native/plugin");
  expect(probe.args.slice(-2)).toEqual(["--no-extensions", "--no-tools"]);
  expect(first.env.T3CODE_OMP_FORM_BRIDGE).toBe(
    Object.hasOwn(OrchestrationV2UserInputQuestion.fields, "formField") ? "1" : undefined,
  );
  expect(buildOmpRpcLaunch(base).args).not.toContain("/verified/r1");
});

it.effect("removes the private read-only policy overlay when launch fails", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const scratch = yield* fs.makeTempDirectoryScoped();
    const launchFailure = yield* Effect.scoped(
      Effect.gen(function* () {
        const overlay = yield* materializeOmpContextPolicy(scratch, 40_000);
        if (platform !== "win32")
          expect((yield* fs.stat(overlay.overlayPath)).mode & 0o777).toBe(0o400);
        return yield* Effect.fail(overlay.overlayPath);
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
      const scratch = yield* fs.makeTempDirectoryScoped();
      const overlay = yield* materializeOmpContextPolicy(scratch, 40_000).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
      );
      expect((yield* fs.stat(overlay.overlayPath)).mode & 0o200).toBe(0o200);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "refuses to delete prefix-only directories, directories with unrelated files, or chmod symlinked config.yml",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const root = yield* fs.makeTempDirectoryScoped();
      const abandonedOwner = (entryName: string) =>
        JSON.stringify({
          version: 1,
          kind: "omp-context-policy-overlay",
          entryName,
          ownerPid: 999_999_999,
          ownerInstanceId: "dead-server-instance",
          childPid: null,
        });

      const prefixOnly = path.join(root, "omp-policy-unowned");
      yield* fs.makeDirectory(prefixOnly, { recursive: true });
      yield* fs.writeFileString(path.join(prefixOnly, "config.yml"), "{}");

      const withExtra = path.join(root, "omp-policy-with-extra");
      yield* fs.makeDirectory(withExtra, { recursive: true });
      yield* fs.writeFileString(
        path.join(withExtra, "owner.json"),
        abandonedOwner("omp-policy-with-extra"),
      );
      yield* fs.writeFileString(path.join(withExtra, "config.yml"), "{}");
      yield* fs.writeFileString(path.join(withExtra, "notes.txt"), "keep");

      const externalDir = yield* fs.makeTempDirectoryScoped();
      const externalSecret = path.join(externalDir, "secret.yml");
      yield* fs.writeFileString(externalSecret, "secret", { mode: 0o400 });
      const symlinkFileDir = path.join(root, "omp-policy-symlink-file");
      yield* fs.makeDirectory(symlinkFileDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(symlinkFileDir, "owner.json"),
        abandonedOwner("omp-policy-symlink-file"),
      );
      yield* fs.symlink(externalSecret, path.join(symlinkFileDir, "config.yml"));

      const symlinkOwnerDir = path.join(root, "omp-policy-symlink-owner");
      yield* fs.makeDirectory(symlinkOwnerDir, { recursive: true });
      const externalOwner = path.join(externalDir, "owner.json");
      yield* fs.writeFileString(externalOwner, abandonedOwner("omp-policy-symlink-owner"));
      yield* fs.symlink(externalOwner, path.join(symlinkOwnerDir, "owner.json"));
      yield* fs.writeFileString(path.join(symlinkOwnerDir, "config.yml"), "{}");

      const verifiedAbandoned = path.join(root, "omp-policy-verified-abandoned");
      yield* fs.makeDirectory(verifiedAbandoned, { recursive: true });
      yield* fs.writeFileString(
        path.join(verifiedAbandoned, "owner.json"),
        abandonedOwner("omp-policy-verified-abandoned"),
      );
      yield* fs.writeFileString(path.join(verifiedAbandoned, "config.yml"), "{}", { mode: 0o400 });

      const result = yield* sweepStaleOmpContextPolicyOverlays(root, {
        isPidAlive: () => false,
      });
      expect(result.deleted).toBe(1);
      expect(yield* fs.exists(verifiedAbandoned)).toBe(false);
      expect(yield* fs.exists(prefixOnly)).toBe(true);
      expect(yield* fs.exists(path.join(withExtra, "notes.txt"))).toBe(true);
      expect(yield* fs.exists(symlinkFileDir)).toBe(true);
      expect(yield* fs.exists(symlinkOwnerDir)).toBe(true);
      if (platform !== "win32") {
        expect((yield* fs.stat(externalSecret)).mode & 0o777).toBe(0o400);
      }

      // Simulated win32 path clears read-only bit on verified regular config.yml without following symlinks.
      const winAbandoned = path.join(root, "omp-policy-win-abandoned");
      yield* fs.makeDirectory(winAbandoned, { recursive: true });
      yield* fs.writeFileString(
        path.join(winAbandoned, "owner.json"),
        abandonedOwner("omp-policy-win-abandoned"),
      );
      yield* fs.writeFileString(path.join(winAbandoned, "config.yml"), "{}", { mode: 0o400 });
      const winResult = yield* sweepStaleOmpContextPolicyOverlays(root, {
        isPidAlive: () => false,
      }).pipe(Effect.provideService(HostProcess.Platform, "win32"));
      expect(winResult.deleted).toBe(1);
      expect(yield* fs.exists(winAbandoned)).toBe(false);
      if (platform !== "win32") {
        expect((yield* fs.stat(externalSecret)).mode & 0o777).toBe(0o400);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
