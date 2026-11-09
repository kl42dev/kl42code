#!/usr/bin/env node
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

const WS_TEAM_ID = "5X68L55TNU";
const REQUIRED_APP_ENTITLEMENTS = [
  "com.apple.security.device.audio-input",
  "com.apple.security.device.camera",
];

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
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("codesign", [...args], { stdout: "pipe", stderr: "pipe" }),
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
    return yield* new WsMacSigningError({ app, detail: `codesign ${args[0]} failed: ${stderr}` });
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
  const workDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-sign-" });
  const appEntitlements = path.join(workDir, "app.plist");
  const helperEntitlements = path.join(workDir, "helper.plist");
  yield* fs.writeFileString(appEntitlements, renderMacAppEntitlements());
  yield* fs.writeFileString(helperEntitlements, renderMacHelperEntitlements());

  const keychain = Option.map(input.keychain, (value) => path.resolve(value));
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
        optionsForFile: (filePath) => ({
          entitlements: filePath === app ? appEntitlements : helperEntitlements,
          hardenedRuntime: true,
        }),
      }),
    catch: (cause) => new WsMacSigningError({ app, detail: "osx-sign failed", cause }),
  });

  yield* codesign(app, ["--verify", "--deep", "--strict", app]);
  const { stderr: signature } = yield* codesign(app, ["-dvv", app]);
  const { stdout: entitlements } = yield* codesign(app, ["-d", "--entitlements", ":-", app]);
  const problems = [
    ...(signature.includes(`TeamIdentifier=${WS_TEAM_ID}`) ? [] : [`TeamIdentifier ${WS_TEAM_ID}`]),
    ...(/flags=0x[0-9a-f]+\([^)]*runtime/u.test(signature) ? [] : ["hardened runtime"]),
    ...REQUIRED_APP_ENTITLEMENTS.filter((key) => !entitlements.includes(`<key>${key}</key>`)),
  ];
  if (problems.length > 0) {
    return yield* new WsMacSigningError({ app, detail: `missing ${problems.join(", ")}` });
  }
  yield* Effect.log(`[ws-sign] Signed and verified ${app}.`);
}, Effect.scoped);

const command = Command.make(
  "ws-sign-macos-app",
  {
    app: Flag.String("app").pipe(Flag.withDescription("Packaged .app from --target dir.")),
    identity: Flag.String("identity").pipe(
      Flag.withDescription("Developer ID Application identity name or SHA-1."),
    ),
    keychain: Flag.String("keychain").pipe(
      Flag.withDescription("Keychain holding the identity."),
      Flag.optional,
    ),
  },
  signApp,
).pipe(Command.withDescription("Sign a WS macOS desktop app with Developer ID entitlements."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
