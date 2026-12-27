#!/usr/bin/env node
import { assertSignedByTeam } from "@t3tools/shared/brand";
// WS Developer ID signing for a packaged `--target dir` macOS app. The upstream
// `--signed` path requires a Clerk passkey provisioning profile WS does not have.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { sign } from "@electron/osx-sign";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { renderMacAppEntitlements, renderMacHelperEntitlements } from "./build-desktop-artifact.ts";
import {
  captureRuntimeFiles,
  encodeRuntimeManifest,
  MANIFEST_FILE,
  nativeKind,
  RESOURCE_DIRECTORY,
  sha256,
} from "../packages/provider-pi-durable/runtime/format.ts";
import {
  signMacPiDurableRuntime,
  verifyMacPiDurableRuntimeSignatures,
  signingTeamId,
  validateBundleBrand,
} from "./pi-durable/macos-sign.ts";
import {
  assertCompiledPiDurablePin,
  checkPiDurableBuildResource,
} from "./pi-durable/build-input.ts";

const REQUIRED_APP_ENTITLEMENTS = [
  "com.apple.security.device.audio-input",
  "com.apple.security.device.camera",
];

const kl42Build = process.env.T3CODE_BRAND === "kl42";

export class WsMacSigningError extends Schema.TaggedError<WsMacSigningError>()(
  "WsMacSigningError",
  { app: Schema.String, detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `${this.app}: ${this.detail}`;
  }
}

const codesign = Effect.fn("wsSignMacosApp.codesign")(function* (
  app: string,
  args: ReadonlyArray<string>,
  command = "codesign",
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, [...args], { stdout: "pipe", stderr: "pipe" }),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      Stream.mkString(Stream.decodeText(child.stdout)),
      Stream.mkString(Stream.decodeText(child.stderr)),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  if (Number(exitCode) !== 0) {
    return yield* new WsMacSigningError({ app, detail: `${command} ${args[0]} failed: ${stderr}` });
  }
  return { stdout, stderr };
}, Effect.scoped);

const signApp = Effect.fn("wsSignMacosApp.sign")(function* (input: {
  readonly app: string;
  readonly identity: string;
  readonly keychain: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const app = path.resolve(input.app);
  const { stdout } = yield* codesign(
    app,
    ["-extract", "CFBundleIdentifier", "raw", "-o", "-", path.join(app, "Contents", "Info.plist")],
    "/usr/bin/plutil",
  );
  const failure = (cause: unknown) => new WsMacSigningError({ app, detail: String(cause), cause });
  const team = yield* Effect.try({
    try: () => {
      validateBundleBrand(stdout.trim(), kl42Build);
      return signingTeamId();
    },
    catch: failure,
  });
  const workDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-sign-" });
  const appEntitlements = path.join(workDir, "app.plist");
  const helperEntitlements = path.join(workDir, "helper.plist");
  yield* fs.writeFileString(appEntitlements, renderMacAppEntitlements());
  yield* fs.writeFileString(helperEntitlements, renderMacHelperEntitlements());

  const keychain = Option.map(input.keychain, (value) => path.resolve(value));
  const resources = path.join(app, "Contents", "Resources", RESOURCE_DIRECTORY);
  const runtime = (yield* fs.exists(resources))
    ? yield* checkPiDurableBuildResource(resources, "darwin-arm64")
    : undefined;
  if (runtime !== undefined) {
    yield* assertCompiledPiDurablePin(
      [path.join(app, "Contents", "Resources", "app.asar")],
      runtime.digest,
    );
    yield* verifyMacPiDurableRuntimeSignatures(resources, runtime.manifest);
  }

  yield* Effect.tryPromise({
    try: () =>
      sign({
        app,
        identity: input.identity,
        ...(Option.isSome(keychain) ? { keychain: keychain.value } : {}),
        platform: "darwin",
        preAutoEntitlements: false,
        preEmbedProvisioningProfile: false,
        batchCodesignCalls: true,
        // The inner code was signed before the backend embedded its manifest digest.
        ignore: (file) => file.startsWith(resources + path.sep),
        optionsForFile: (filePath) => ({
          entitlements: filePath === app ? appEntitlements : helperEntitlements,
          hardenedRuntime: true,
        }),
      }),
    catch: (cause) => new WsMacSigningError({ app, detail: "osx-sign failed", cause }),
  });

  yield* codesign(app, ["--verify", "--deep", "--strict", app]);
  if (runtime !== undefined) {
    yield* checkPiDurableBuildResource(resources, "darwin-arm64", runtime.digest);
    yield* verifyMacPiDurableRuntimeSignatures(resources, runtime.manifest);
  }
  const { stderr: signature } = yield* codesign(app, ["-dvv", app]);
  const { stdout: entitlements } = yield* codesign(app, ["-d", "--entitlements", ":-", app]);
  yield* Effect.try({ try: () => assertSignedByTeam(signature, team), catch: failure });
  const problems = [
    ...(/flags=0x[0-9a-f]+\([^)]*runtime/u.test(signature) ? [] : ["hardened runtime"]),
    ...REQUIRED_APP_ENTITLEMENTS.filter((key) => !entitlements.includes(`<key>${key}</key>`)),
  ];
  if (problems.length > 0) {
    return yield* new WsMacSigningError({ app, detail: `missing ${problems.join(", ")}` });
  }
  yield* Effect.log(`[ws-sign] Signed and verified ${app}.`);
}, Effect.scoped);

const signRuntime = Effect.fn("wsSignMacosApp.signRuntime")(function* (input: {
  readonly runtimeDir: string;
  readonly identity: string;
  readonly keychain: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.resolve(input.runtimeDir);
  const { manifest } = yield* checkPiDurableBuildResource(directory, "darwin-arm64");
  const workDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-durable-sign-" });
  const nodeEntitlements = path.join(workDir, "node.plist");
  yield* fs.writeFileString(nodeEntitlements, renderMacHelperEntitlements(), { mode: 0o600 });
  yield* signMacPiDurableRuntime({
    directory,
    manifest,
    identity: input.identity,
    keychain: Option.getOrUndefined(
      Option.map(input.keychain, (keychain) => path.resolve(keychain)),
    ),
    nodeEntitlements,
  });

  const files = yield* Effect.tryPromise({
    try: () => captureRuntimeFiles(directory, "darwin-arm64"),
    catch: () =>
      new WsMacSigningError({ app: directory, detail: "could not hash the signed runtime" }),
  });
  if (
    files.length !== manifest.files.length ||
    files.some((file, index) => {
      const original = manifest.files[index];
      return (
        original?.path !== file.path ||
        (nativeKind(file.path) === undefined && original.sha256 !== file.sha256)
      );
    })
  ) {
    return yield* new WsMacSigningError({
      app: directory,
      detail: "the runtime file closure changed during signing",
    });
  }

  const manifestBytes = encodeRuntimeManifest({ ...manifest, files });
  const manifestPath = path.join(directory, MANIFEST_FILE);
  yield* fs.writeFile(manifestPath, manifestBytes, { mode: 0o644 });
  const digest = sha256(manifestBytes);
  yield* checkPiDurableBuildResource(directory, "darwin-arm64", digest);
  yield* Effect.log(`[ws-sign] Signed and sealed the Pi Durable runtime (${digest}).`);
}, Effect.scoped);

const identity = Flag.String("identity").pipe(
  Flag.withDescription("Developer ID Application identity name or SHA-1."),
);
const keychain = Flag.String("keychain").pipe(
  Flag.withDescription("Keychain holding the identity."),
  Flag.optional,
);

const command = Command.make(
  "ws-sign-macos-app",
  {
    app: Flag.String("app").pipe(Flag.withDescription("Packaged .app from --target dir.")),
    identity,
    keychain,
  },
  signApp,
).pipe(
  Command.withDescription("Sign a WS macOS desktop app with Developer ID entitlements."),
  Command.withSubcommands([
    Command.make(
      "runtime",
      { runtimeDir: Flag.String("runtime-dir"), identity, keychain },
      signRuntime,
    ).pipe(
      Command.withDescription("Sign and seal the Pi Durable runtime before compiling the server."),
    ),
  ]),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
