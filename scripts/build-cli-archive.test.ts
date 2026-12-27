import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { FetchHttpClient } from "effect/http";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";

import {
  awaitCliNotarization,
  buildCliArchive,
  cliArchiveTarArgs,
  dereferenceHardLinks,
  LINUX_LIBATOMIC_DIR_ENV,
  prepareLinuxLibatomic,
  readPreparedLibatomic,
  signMacArchiveContents,
  stageWebClient,
  stagePreparedLinuxLibatomic,
} from "./build-cli-archive.ts";
import { smokeCliArchive } from "./smoke-cli-archive.ts";
import { makeRuntimeFixture } from "./pi-durable/test-runtime.ts";

const wsVersion = "0.1.12-nightly.20261121.ws-900011.1";

const kl42Version = wsVersion.replace(".ws-", ".kl42-");
it.effect.each([
  { version: kl42Version, marker: undefined },
  { version: kl42Version, marker: "default" },
  { version: wsVersion, marker: "kl42" },
])("rejects $version with client marker $marker before copying", ({ version, marker }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const source = root + "/client";
    const target = root + "/stage";
    yield* fs.makeDirectory(source);
    if (marker) yield* fs.writeFileString(source + "/compiled-brand.txt", marker);
    const error = yield* Effect.flip(stageWebClient(source, target, version));
    assert.equal(error._tag, "CliArchiveBrandMismatchError");
    assert.isFalse(yield* fs.exists(target));
  }).pipe(Effect.provide(NodeServices.layer)),
);

const signedEnv = {
  T3CODE_CLI_MAC_SIGN_IDENTITY: "Developer ID Application: Test (TEAM)",
  APPLE_API_KEY: "/tmp/AuthKey_TEST.p8",
  APPLE_API_KEY_ID: "TEST",
  APPLE_API_ISSUER: "issuer",
};

type NotaryReply = { readonly exitCode: number; readonly stdout?: string };

/** Stands in for `xcrun notarytool`, codesign and ditto; records each invocation. */
function stubSpawner(notary: (subcommand: string) => NotaryReply, signature = "") {
  const calls: Array<ReadonlyArray<string>> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    const argv = ChildProcess.isStandardCommand(command)
      ? [command.command, ...command.args.map(String)]
      : [];
    calls.push(argv);
    const reply: NotaryReply =
      argv[1] === "notarytool" ? notary(argv[2] ?? "") : { exitCode: 0, stdout: signature };
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(reply.exitCode)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: reply.stdout ? Stream.make(new TextEncoder().encode(reply.stdout)) : Stream.empty,
        stderr: Stream.empty,
        all: reply.stdout ? Stream.make(new TextEncoder().encode(reply.stdout)) : Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
  return { calls, spawner };
}

const withStubs = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  stub: ReturnType<typeof stubSpawner>,
  env: Record<string, string> = signedEnv,
) =>
  effect.pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, stub.spawner),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );

const makeContent = Effect.fn("test.makeContent")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-notary-" });
  const contentDir = path.join(root, "content");
  yield* fs.makeDirectory(contentDir);
  const executablePath = path.join(contentDir, "t3");
  yield* fs.writeFileString(executablePath, "t3");
  return { root, contentDir, executablePath, submissionFile: path.join(root, "submission") };
});

const notarySubcommands = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter((argv) => argv[1] === "notarytool").map((argv) => argv.slice(2));

it.layer(Layer.merge(NodeServices.layer, Digest.layerWebCrypto))(
  "CLI archive without a Pi Durable companion",
  (it) => {
    it.effect.each([{}, { T3CODE_BUILD_REQUIRE_PI_DURABLE: "1" }])(
      "uses the opt-in switch for archive inputs (%j)",
      (env) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-inputs-" });
          const build = buildCliArchive({
            platform: "mac",
            arch: "arm64",
            version: wsVersion,
            outputDir: root,
            resourceMonitorDir: Option.none(),
            notarySubmissionFile: Option.none(),
          }).pipe(
            Effect.provideService(Path.Path, { ...path, fromFileUrl: () => Effect.succeed(root) }),
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
          );
          assert.propertyVal(
            yield* Effect.flip(build),
            "_tag",
            env.T3CODE_BUILD_REQUIRE_PI_DURABLE
              ? "PiDurableBuildInputError"
              : "CliArchiveInputMissingError",
          );
        }),
    );

    it.effect.each([{}, { T3CODE_BUILD_REQUIRE_PI_DURABLE: "1" }])(
      "uses the opt-in switch for native smoke (%j)",
      (env) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-layout-" });
          yield* fs.makeDirectory(path.join(root, "extracted"));
          const smoke = smokeCliArchive({
            archive: "fixture",
            expectVersion: wsVersion,
            piDurableSha256: Option.none(),
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              makeTempDirectory: () => Effect.succeed(root),
            }),
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provideService(HostProcess.Architecture, "arm64"),
            Effect.provide([NetService.layer, FetchHttpClient.layer]),
          );
          const error = yield* Effect.flip(
            withStubs(
              smoke,
              stubSpawner(() => ({ exitCode: 1 })),
              env,
            ),
          );
          assert.propertyVal(
            error,
            "step",
            env.T3CODE_BUILD_REQUIRE_PI_DURABLE
              ? "checking the Pi Durable companion"
              : "checking the archive layout",
          );
          assert.propertyVal(
            error,
            "detail",
            env.T3CODE_BUILD_REQUIRE_PI_DURABLE ? "missing pi-durable" : "missing t3",
          );
        }),
    );
  },
);

it.layer(NodeServices.layer)("build-cli-archive notarization", (it) => {
  it.effect("records a deferred submission without waiting, then gates on Accepted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      // Apple documents id and path for an unwaited submit; a pending status must not fail it.
      for (const submitted of [
        '{"id":"new-id","message":"Successfully uploaded file","path":"t3.zip"}',
        '{"id":"new-id","status":"In Progress"}',
      ]) {
        const content = yield* makeContent();
        yield* fs.writeFileString(content.submissionFile, "stale-id");
        const stub = stubSpawner((subcommand) =>
          subcommand === "submit"
            ? { exitCode: 0, stdout: submitted }
            : { exitCode: 0, stdout: '{"id":"new-id","status":"Accepted"}' },
        );

        yield* withStubs(
          signMacArchiveContents({
            version: "1.2.3",
            repoRoot: content.root,
            contentDir: content.contentDir,
            executablePath: content.executablePath,
            notarySubmissionFile: Option.some(content.submissionFile),
          }),
          stub,
        );
        assert.equal(yield* fs.readFileString(content.submissionFile), "new-id");
        const [submit] = notarySubcommands(stub.calls);
        assert.equal(submit?.[0], "submit");
        assert.isFalse(submit?.includes("--wait"));

        yield* withStubs(awaitCliNotarization(content.submissionFile), stub);
        assert.deepEqual(notarySubcommands(stub.calls)[1]?.slice(0, 2), ["wait", "new-id"]);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("fails the gate unless Apple accepted the submission", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cases: ReadonlyArray<{
        readonly name: string;
        readonly wait: NotaryReply;
        readonly submitted?: boolean;
        readonly env?: Record<string, string>;
        readonly error: string | undefined;
        readonly fetchesLog?: boolean;
      }> = [
        {
          name: "invalid",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"Invalid"}' },
          error: "CliArchiveNotarizationRejectedError",
          fetchesLog: true,
        },
        {
          name: "rejected with a non-zero exit",
          wait: { exitCode: 1, stdout: '{"id":"sub","status":"Rejected"}' },
          error: "CliArchiveNotarizationRejectedError",
          fetchesLog: true,
        },
        {
          name: "still in progress",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"In Progress"}' },
          error: "CliArchiveNotarizationRejectedError",
        },
        {
          name: "still in progress with a non-zero exit",
          wait: { exitCode: 1, stdout: '{"id":"sub","status":"In Progress"}' },
          error: "CliArchiveCommandFailedError",
        },
        {
          name: "notarytool failed",
          wait: { exitCode: 69 },
          error: "CliArchiveCommandFailedError",
        },
        {
          name: "no status",
          wait: { exitCode: 0, stdout: '{"id":"sub"}' },
          error: "CliArchiveNotarizationRejectedError",
        },
        {
          name: "accepted with a non-zero exit",
          wait: { exitCode: 1, stdout: '{"id":"sub","status":"Accepted"}' },
          error: "CliArchiveCommandFailedError",
        },
        {
          name: "submission missing",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"Accepted"}' },
          submitted: false,
          error: "CliArchiveInputMissingError",
        },
        {
          name: "submission without credentials",
          wait: { exitCode: 0, stdout: '{"id":"sub","status":"Accepted"}' },
          env: { T3CODE_CLI_MAC_SIGN_IDENTITY: signedEnv.T3CODE_CLI_MAC_SIGN_IDENTITY },
          error: "CliArchiveInputMissingError",
        },
        {
          name: "notarization not configured",
          wait: { exitCode: 0 },
          submitted: false,
          env: {},
          error: undefined,
        },
      ];
      for (const testCase of cases) {
        const content = yield* makeContent();
        if (testCase.submitted !== false) yield* fs.writeFileString(content.submissionFile, "sub");
        const stub = stubSpawner(() => testCase.wait);
        const exit = yield* withStubs(
          awaitCliNotarization(content.submissionFile),
          stub,
          testCase.env,
        ).pipe(Effect.flip, Effect.option);
        assert.equal(Option.getOrUndefined(exit)?._tag, testCase.error, testCase.name);
        assert.equal(
          notarySubcommands(stub.calls).some((argv) => argv[0] === "log"),
          testCase.fetchesLog ?? false,
          testCase.name,
        );
      }
    }).pipe(Effect.scoped),
  );

  it.effect.each(["1.2.3", wsVersion, wsVersion.replace(".ws-", ".kl42-")])(
    "signs the server executables with stable identifiers for %s",
    (version) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const content = yield* makeContent();
        const monitorDir = path.join(content.contentDir, "resource-monitor");
        yield* fs.makeDirectory(monitorDir);
        yield* fs.writeFileString(path.join(monitorDir, "t3-resource-monitor"), "monitor");
        const stub = stubSpawner(() => ({ exitCode: 0 }));

        // Ad hoc is where codesign otherwise derives `t3-<Mach-O UUID>`.
        yield* withStubs(
          signMacArchiveContents({
            version,
            repoRoot: content.root,
            contentDir: content.contentDir,
            executablePath: content.executablePath,
            notarySubmissionFile: Option.none(),
          }),
          stub,
          {},
        );
        const identifierOf = (name: string) => {
          const argv = stub.calls.find(
            (call) => call[0] === "codesign" && call.at(-1)?.endsWith(`/${name}`),
          );
          return argv?.[argv.indexOf("--identifier") + 1];
        };
        assert.equal(identifierOf("t3"), version.includes(".kl42-") ? "kl42code" : "t3");
        assert.equal(identifierOf("t3-resource-monitor"), "t3-resource-monitor");
      }).pipe(Effect.scoped),
  );

  it.effect.each([
    { name: "no team is configured", teamId: undefined, signs: false, reason: "KL42CODE_APPLE" },
    { name: "the legacy team is configured", teamId: "5X68L55TNU", signs: false, reason: "legacy" },
    { name: "the upstream team is configured", teamId: "ARK85ZXQ4Z", signs: false, reason: "T3" },
    { name: "another team signed", teamId: "ABCDE12345", signs: true, reason: "5X68L55TNU" },
  ])("refuses a kl42 Code release when $name", ({ teamId, signs, reason }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const content = yield* makeContent();
      yield* fs.writeFileString(content.submissionFile, "stale-id");
      const stub = stubSpawner(() => ({ exitCode: 0 }), "TeamIdentifier=5X68L55TNU\n");
      const error = yield* withStubs(
        signMacArchiveContents({
          version: "0.1.12-nightly.20261227.kl42-900012.1",
          repoRoot: content.root,
          contentDir: content.contentDir,
          executablePath: content.executablePath,
          notarySubmissionFile: Option.some(content.submissionFile),
        }),
        stub,
      ).pipe(
        Effect.provideService(
          HostProcess.Environment,
          teamId === undefined ? {} : { KL42CODE_APPLE_TEAM_ID: teamId },
        ),
        Effect.flip,
      );
      assert.equal(error._tag, "CliArchiveSigningTeamError");
      assert.include(error.message, reason);
      assert.equal(
        stub.calls.some((argv) => argv[0] === "codesign"),
        signs,
      );
      assert.isEmpty(notarySubcommands(stub.calls));
      // await-notarization would approve the earlier build's id.
      assert.isFalse(yield* fs.exists(content.submissionFile));
    }).pipe(Effect.scoped),
  );

  it.effect("submits a WS release for notarization only when the WS team signed it", () =>
    Effect.gen(function* () {
      const sign = Effect.fn(function* (team: string) {
        const content = yield* makeContent();
        const stub = stubSpawner(
          () => ({ exitCode: 0, stdout: '{"id":"sub","status":"Accepted"}' }),
          `TeamIdentifier=${team}\n`,
        );
        const error = yield* withStubs(
          signMacArchiveContents({
            version: wsVersion,
            repoRoot: content.root,
            contentDir: content.contentDir,
            executablePath: content.executablePath,
            notarySubmissionFile: Option.none(),
          }),
          stub,
        ).pipe(Effect.flip, Effect.option);
        return { error: Option.getOrUndefined(error), submitted: notarySubcommands(stub.calls) };
      });
      for (const team of ["ABCDE12345", "ARK85ZXQ4Z"]) {
        const refused = yield* sign(team);
        assert.equal(refused.error?._tag, "CliArchiveSigningTeamError");
        assert.isEmpty(refused.submitted);
      }
      const signed = yield* sign("5X68L55TNU");
      assert.isUndefined(signed.error);
      assert.lengthOf(signed.submitted, 1);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    "0.1.12-nightly.20261227.kl42-90001.1",
    "0.1.12-nightly.20261227.kl42-900012.1+build",
    "0.1.12-nightly.20261227.ws-900011.13+build",
  ])("refuses to build or sign malformed private version %s", (version) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const content = yield* makeContent();
      const notarySubmissionFile = Option.some(content.submissionFile);
      const stub = stubSpawner(() => ({ exitCode: 0 }));
      const attempts = [
        signMacArchiveContents({
          version,
          repoRoot: content.root,
          contentDir: content.contentDir,
          executablePath: content.executablePath,
          notarySubmissionFile,
        }),
        buildCliArchive({
          platform: "mac",
          arch: "arm64",
          version,
          outputDir: content.root,
          resourceMonitorDir: Option.none(),
          notarySubmissionFile,
        }).pipe(Effect.provide(Digest.layerWebCrypto)),
      ];
      for (const attempt of attempts) {
        yield* fs.writeFileString(content.submissionFile, "stale-id");
        const error = yield* withStubs(attempt, stub).pipe(Effect.flip);
        assert.equal(error._tag, "CliArchiveVersionError");
        assert.include(error.message, version);
        assert.isFalse(yield* fs.exists(content.submissionFile));
      }
      assert.isEmpty(stub.calls);
    }).pipe(Effect.scoped),
  );

  it.effect("fails a standalone build whose waited submission is not Accepted", () =>
    Effect.gen(function* () {
      const content = yield* makeContent();
      const stub = stubSpawner(() => ({ exitCode: 0, stdout: '{"id":"sub","status":"Invalid"}' }));
      const error = yield* withStubs(
        signMacArchiveContents({
          version: "1.2.3",
          repoRoot: content.root,
          contentDir: content.contentDir,
          executablePath: content.executablePath,
          notarySubmissionFile: Option.none(),
        }),
        stub,
      ).pipe(Effect.flip);
      assert.equal(error._tag, "CliArchiveNotarizationRejectedError");
      assert.isTrue(notarySubcommands(stub.calls)[0]?.includes("--wait"));
    }).pipe(Effect.scoped),
  );
});

it.layer(Layer.merge(NodeServices.layer, Digest.layerWebCrypto))(
  "CLI archive runtime signatures",
  (it) => {
    it.effect.each(["linux", "darwin"] as const)(
      "checks Darwin companion signatures on the Mac host (%s)",
      (hostPlatform) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-signatures-" });
          const resource = path.join(root, "input");
          const digest = yield* makeRuntimeFixture(resource, "darwin-arm64");
          const dist = path.join(root, "apps/server/dist-exe");
          yield* fs.makeDirectory(dist, { recursive: true });
          yield* fs.writeFileString(path.join(dist, "t3-darwin-arm64"), digest);
          const build = buildCliArchive({
            platform: "mac",
            arch: "arm64",
            version: wsVersion,
            outputDir: root,
            resourceMonitorDir: Option.none(),
            notarySubmissionFile: Option.none(),
          }).pipe(
            Effect.provideService(Path.Path, { ...path, fromFileUrl: () => Effect.succeed(root) }),
            Effect.provideService(HostProcess.Platform, hostPlatform),
          );
          const stub = stubSpawner(() => ({ exitCode: 1 }));
          const error = yield* Effect.flip(
            withStubs(build, stub, { T3CODE_BUILD_PI_DURABLE_RUNTIME_DIR: resource }),
          );
          if (hostPlatform === "darwin") {
            assert.propertyVal(error, "_tag", "PiDurableCodeSignatureError");
            assert.propertyVal(error, "step", "team-and-runtime");
          } else {
            assert.propertyVal(error, "_tag", "CliArchiveInputMissingError");
          }
        }),
    );
  },
);

/** The ELF header fields the bundle check reads: 64-bit, little-endian, shared object, machine. */
const elfSharedObject = (machine: number) => {
  const bytes = new Uint8Array(64);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  const view = new DataView(bytes.buffer);
  view.setUint16(16, 3, true);
  view.setUint16(18, machine, true);
  return bytes;
};
const ELF_X64 = 62;
const ELF_ARM64 = 183;
const UBUNTU_NOTICE = [
  "libatomic.so.1 is copied from the Ubuntu package libatomic1 14.2.0-4ubuntu2~24.04.1.",
  "Source: https://launchpad.net/ubuntu/+source/gcc-14/14.2.0-4ubuntu2~24.04.1",
  "",
  "",
].join("\n");

/** Lays out lib/ as a Linux-built archive has it, then prepares a bundle from it. */
const makePreparedBundle = Effect.fn("test.makePreparedBundle")(function* (machine = ELF_X64) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-libatomic-test-" });
  const libDir = path.join(root, "linux/t3-test-linux-x64/lib");
  yield* fs.makeDirectory(libDir, { recursive: true });
  yield* fs.writeFile(path.join(libDir, "libatomic.so.1"), elfSharedObject(machine));
  yield* fs.writeFileString(
    path.join(libDir, "libatomic.so.1.LICENSE"),
    `${UBUNTU_NOTICE}older license text`,
  );
  const bundle = path.join(root, "bundle");
  yield* prepareLinuxLibatomic({ from: path.join(root, "linux"), outputDir: bundle });
  return { root, bundle };
});

const repoRoot = Effect.flatMap(Effect.service(Path.Path), (path) =>
  path.fromFileUrl(new URL("..", import.meta.url)),
);

it.layer(Layer.mergeAll(NodeServices.layer, Digest.layerWebCrypto))(
  "build-cli-archive Linux packaging on other hosts",
  (it) => {
    it.effect("accepts only a complete bundle for the target architecture", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* repoRoot;
        const cases: ReadonlyArray<{
          readonly name: string;
          readonly arch?: "x64" | "arm64";
          readonly machine?: number;
          readonly mutate?: (
            bundle: string,
            scratch: string,
          ) => Effect.Effect<void, PlatformError.PlatformError>;
          readonly reason: string | undefined;
        }> = [
          { name: "prepared bundle", reason: undefined },
          {
            name: "missing library",
            mutate: (bundle) => fs.remove(path.join(bundle, "libatomic.so.1")),
            reason: "missing libatomic.so.1",
          },
          {
            name: "wrong architecture",
            machine: ELF_ARM64,
            reason: "libatomic.so.1 is a linux-arm64 shared object, expected linux-x64",
          },
          {
            name: "missing license",
            mutate: (bundle) => fs.remove(path.join(bundle, "libatomic.so.1.LICENSE")),
            reason: "missing libatomic.so.1.LICENSE",
          },
          {
            name: "license without the source notice",
            mutate: (bundle) =>
              Effect.gen(function* () {
                const license = path.join(bundle, "libatomic.so.1.LICENSE");
                const text = yield* fs.readFileString(license);
                yield* fs.writeFileString(license, text.slice(text.indexOf("\n\n") + 2));
              }),
            reason: "libatomic.so.1.LICENSE must be the Ubuntu package and source notice",
          },
          {
            name: "library replaced after preparation",
            mutate: (bundle) =>
              fs.writeFile(
                path.join(bundle, "libatomic.so.1"),
                elfSharedObject(ELF_X64).fill(1, 40),
              ),
            reason: "provenance.json does not match the bundled files",
          },
          {
            name: "symlink out of the bundle",
            mutate: (bundle, scratch) =>
              Effect.gen(function* () {
                const outside = path.join(scratch, "outside.so");
                yield* fs.rename(path.join(bundle, "libatomic.so.1"), outside);
                yield* fs.symlink(outside, path.join(bundle, "libatomic.so.1"));
              }),
            reason: "libatomic.so.1 is a SymbolicLink, not a regular file",
          },
          {
            name: "extra entry",
            mutate: (bundle) => fs.writeFileString(path.join(bundle, "notes.txt"), ""),
            reason: "unexpected entries notes.txt",
          },
        ];
        for (const testCase of cases) {
          const { root: scratch, bundle } = yield* makePreparedBundle(testCase.machine);
          if (testCase.mutate) yield* testCase.mutate(bundle, scratch);
          const result = yield* readPreparedLibatomic({
            dir: bundle,
            arch: testCase.arch ?? "x64",
            repoRoot: root,
          }).pipe(Effect.flip, Effect.option);
          const error = Option.getOrUndefined(result);
          if (testCase.reason === undefined) {
            assert.isUndefined(error, testCase.name);
          } else {
            assert.equal(error?._tag, "CliArchivePreparedLibatomicError", testCase.name);
            assert.include(error?.message ?? "", testCase.reason, testCase.name);
          }
        }
      }).pipe(Effect.scoped),
    );

    it.effect("prepares from a Linux archive and records where the bytes came from", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, bundle } = yield* makePreparedBundle();
        const vendored = yield* fs.readFileString(
          path.join(yield* repoRoot, "scripts/licenses/libatomic.LICENSE"),
        );
        // A native build at this checkout writes the notice followed by the vendored license.
        assert.equal(
          yield* fs.readFileString(path.join(bundle, "libatomic.so.1.LICENSE")),
          `${UBUNTU_NOTICE}${vendored}`,
        );

        const archive = path.join(root, "t3-test-linux-x64.tar.gz");
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        yield* spawner.exitCode(
          ChildProcess.make("tar", ["-czf", archive, "-C", path.join(root, "linux"), "."]),
        );
        const fromArchive = path.join(root, "from-archive");
        yield* prepareLinuxLibatomic({ from: archive, outputDir: fromArchive });
        const provenance = yield* fs.readFileString(path.join(fromArchive, "provenance.json"));
        const digest = yield* Digest.Digest;
        const archiveSha256 = yield* digest.digestHex(Digest.sha256, yield* fs.readFile(archive));
        assert.include(provenance, `"package":"libatomic1"`);
        assert.include(provenance, `"version":"14.2.0-4ubuntu2~24.04.1"`);
        assert.include(
          provenance,
          `"preparedFrom":{"file":"t3-test-linux-x64.tar.gz","sha256":"${archiveSha256}"}`,
        );
      }).pipe(Effect.scoped),
    );

    it.effect("stages a prepared bundle on a non-Linux host and requires one", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, bundle } = yield* makePreparedBundle();
        const contentDir = path.join(root, "content");
        yield* fs.makeDirectory(contentDir);
        const executablePath = path.join(contentDir, "t3");
        yield* fs.writeFileString(executablePath, "t3");
        const checkout = yield* repoRoot;
        const stage = (env: Record<string, string>) => {
          const stub = stubSpawner(() => ({ exitCode: 0 }));
          return withStubs(
            stagePreparedLinuxLibatomic({
              repoRoot: checkout,
              contentDir,
              executablePath,
              arch: "x64",
            }).pipe(Effect.provideService(HostProcess.Platform, "darwin")),
            stub,
            env,
          ).pipe(Effect.as(stub.calls));
        };

        const missing = yield* stage({}).pipe(Effect.flip);
        assert.equal(missing._tag, "CliArchiveInputMissingError");
        assert.include(missing.message, LINUX_LIBATOMIC_DIR_ENV);
        assert.include(missing.message, "prepare-linux-libatomic");

        const calls = yield* stage({ [LINUX_LIBATOMIC_DIR_ENV]: bundle });
        assert.deepEqual(calls, [["patchelf", "--set-rpath", "$ORIGIN/lib", executablePath]]);
        assert.deepEqual((yield* fs.readDirectory(path.join(contentDir, "lib"))).toSorted(), [
          "libatomic.so.1",
          "libatomic.so.1.LICENSE",
        ]);
        for (const name of ["libatomic.so.1", "libatomic.so.1.LICENSE"]) {
          assert.equal((yield* fs.stat(path.join(contentDir, "lib", name))).mode & 0o777, 0o644);
        }
      }).pipe(Effect.scoped),
    );

    it("passes --hard-dereference only to GNU tar for Linux archives", () => {
      const tarArgs = (platform: "linux" | "mac", gnuTar: boolean) =>
        cliArchiveTarArgs({ platform, gnuTar, archivePath: "a.tgz", stageRoot: "/s", stem: "t3" });
      assert.deepEqual(tarArgs("linux", true), [
        "--hard-dereference",
        "-czf",
        "a.tgz",
        "-C",
        "/s",
        "t3",
      ]);
      assert.deepEqual(tarArgs("linux", false), ["-czf", "a.tgz", "-C", "/s", "t3"]);
      assert.deepEqual(tarArgs("mac", true), ["-czf", "a.tgz", "-C", "/s", "t3"]);
    });

    it.effect("gives hardlinked files their own inode with the same bytes and mode", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hardlink-" });
        yield* fs.makeDirectory(path.join(root, "a"));
        const first = path.join(root, "a/tool");
        const second = path.join(root, "tool");
        yield* fs.writeFileString(first, "#!/bin/sh\n");
        yield* fs.chmod(first, 0o755);
        yield* fs.link(first, second);

        yield* dereferenceHardLinks(root);
        for (const file of [first, second]) {
          const info = yield* fs.lstat(file);
          assert.equal(Option.getOrUndefined(info.nlink), 1n, file);
          assert.equal(info.mode & 0o777, 0o755, file);
          assert.equal(yield* fs.readFileString(file), "#!/bin/sh\n");
        }
      }).pipe(Effect.scoped),
    );
  },
);
