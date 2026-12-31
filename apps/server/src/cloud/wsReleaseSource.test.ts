import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { HttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import { checkReleaseAvailability } from "./releaseAvailability.ts";
import {
  downloadWsReleaseAsset,
  newestWsReleaseVersion,
  usesWsReleaseSource,
  wsReleaseFailureReason,
} from "./wsReleaseSource.ts";

const wsVersion = "0.1.10-nightly.20261114.ws-900008.3";
const kl42Version = "0.1.12-nightly.20261227.kl42-900012.2";

describe("usesWsReleaseSource", () => {
  it("routes a WS target or a WS build to the private releases", () => {
    assert.isTrue(usesWsReleaseSource(wsVersion, "0.1.9"));
    assert.isTrue(usesWsReleaseSource("0.1.11-nightly.20261120.4800", wsVersion));
    assert.isFalse(usesWsReleaseSource("0.1.11-nightly.20261120.4800", "0.1.9"));
    assert.isFalse(usesWsReleaseSource("0.1.9", "0.1.9"));
    assert.isTrue(usesWsReleaseSource(kl42Version, "0.1.9"));
  });

  it.effect.each([
    "0.1.12-nightly.20261227.kl42-90001.1",
    "0.1.12-nightly.20261227.kl42-900012.1+build",
    "0.1.12-nightly.20261227.ws-900011.13+build",
  ])("refuses malformed private version %s without contacting any repository", (version) =>
    Effect.gen(function* () {
      assert.isTrue(usesWsReleaseSource(version, "0.1.9"));
      assert.isTrue(usesWsReleaseSource("0.1.9", version));
      const runner = ProcessRunner.ProcessRunner.of({
        run: (input) => Effect.die(`unexpected command ${input.command}`),
      });
      const listed = yield* newestWsReleaseVersion(runner, version).pipe(Effect.flip);
      assert.include(listed.reason, version);
      const downloaded = yield* downloadWsReleaseAsset({
        fs: yield* FileSystem.FileSystem,
        path: yield* Path.Path,
        runner,
        version,
        fileName: "SHA256SUMS",
      }).pipe(Effect.flip);
      assert.include(downloaded.reason, version);
    }).pipe(
      Effect.provideService(HostProcess.Environment, {
        KL42CODE_RELEASES_REPOSITORY: "example/releases",
      }),
      Effect.provide(NodeServices.layer),
    ),
  );
});

describe("wsReleaseFailureReason", () => {
  const subject = { version: wsVersion, asset: "SHA256SUMS" };
  const exited = (code: number, stderr: string) => ({ kind: "exited" as const, code, stderr });
  it.each([
    [{ kind: "spawn-failed" as const }, "Install GitHub CLI"],
    [exited(4, "To get started with GitHub CLI, please run:  gh auth login"), "not authenticated"],
    [exited(1, "HTTP 401: Bad credentials (https://api.github.com/...)"), "not authenticated"],
    [exited(1, "release not found"), `WS release ${wsVersion} was not found`],
    [exited(1, "no assets match the file pattern"), "has no SHA256SUMS"],
    [{ kind: "timed-out" as const }, "timed out"],
    [exited(2, "unexpected failure\nmore"), "(exit code 2)"],
    [exited(1, "Get https://example.test/?token=fixture-secret: network error"), "(exit code 1)"],
  ])("explains %j", (outcome, expected) => {
    const reason = wsReleaseFailureReason(outcome, subject);
    assert.include(reason, expected);
    assert.include(reason, "klukacin/t3code-ws-releases");
    assert.notInclude(reason, "pingdotgg");
    if (outcome.kind === "exited") assert.notInclude(reason, outcome.stderr);
  });
});

const listingRunner = (stdout: string, repository = "klukacin/t3code-ws-releases") =>
  ProcessRunner.ProcessRunner.of({
    run: (input) =>
      input.command === "gh" && input.args.includes(repository)
        ? Effect.succeed({
            stdout,
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          })
        : Effect.die(`unexpected command ${input.command} ${input.args.join(" ")}`),
  });

describe("newestWsReleaseVersion", () => {
  it.effect("picks the newest WS tag and skips drafts and channel tags", () =>
    Effect.gen(function* () {
      const newest = yield* newestWsReleaseVersion(
        listingRunner(
          JSON.stringify([
            { tagName: "0.1.10-nightly.20261114.ws-900008.4", isDraft: true },
            { tagName: "ws-channel" },
            { tagName: "0.1.8-nightly.20261109.900002" },
            { tagName: "0.1.10-nightly.20261114.ws-900008.1" },
            { tagName: wsVersion },
            { tagName: "0.1.10-nightly.20261114.ws-900008.9+build" },
            { tagName: "0.1.8-nightly.20261109.ws-900002.1" },
          ]),
        ),
        wsVersion,
      );
      assert.equal(newest, wsVersion);
      const none = yield* newestWsReleaseVersion(
        listingRunner(JSON.stringify([{ tagName: "ws-channel" }])),
        wsVersion,
      ).pipe(Effect.flip);
      assert.include(none.reason, "No WS release is published");
    }),
  );

  it.effect("lists kl42 Code releases only from the configured repository", () =>
    Effect.gen(function* () {
      const list = (env: Record<string, string>) =>
        newestWsReleaseVersion(
          listingRunner(
            JSON.stringify([
              { tagName: "0.1.12-nightly.20261227.kl42-900012.1" },
              { tagName: kl42Version },
              { tagName: "0.1.12-nightly.20261227.ws-900099.1" },
            ]),
            "example/releases",
          ),
          kl42Version,
        ).pipe(Effect.provideService(HostProcess.Environment, env));
      assert.equal(yield* list({ KL42CODE_RELEASES_REPOSITORY: "example/releases" }), kl42Version);
      const unset = yield* list({}).pipe(Effect.flip);
      assert.include(unset.reason, "KL42CODE_RELEASES_REPOSITORY");
    }),
  );
});

describe("checkReleaseAvailability", () => {
  const archive = `kl42code-${kl42Version}-linux-x64.tar.gz`;
  /** A host whose gh fails with `download`, and which can or cannot list the repository. */
  const check = Effect.fnUntraced(function* (
    download: { readonly stderr: string } | { readonly checksums: string },
    {
      canList = true,
      assets = [archive],
      env = { KL42CODE_RELEASES_REPOSITORY: "example/releases" },
    }: {
      readonly canList?: boolean;
      readonly assets?: ReadonlyArray<string>;
      readonly env?: Record<string, string>;
    } = {},
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const exit = (code: number, stderr = "", stdout = "[]") => ({
      stdout,
      stderr,
      code: ChildProcessSpawner.ExitCode(code),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
    const runner = ProcessRunner.ProcessRunner.of({
      run: (input) =>
        Effect.gen(function* () {
          if (input.args[1] === "list") return exit(canList ? 0 : 1, "Could not resolve");
          if ("stderr" in download) return exit(1, download.stderr);
          if (input.args[1] === "view") {
            return exit(0, "", JSON.stringify({ assets: assets.map((name) => ({ name })) }));
          }
          const directory = input.args[input.args.indexOf("--dir") + 1]!;
          yield* fs
            .writeFileString(path.join(directory, "SHA256SUMS"), download.checksums)
            .pipe(Effect.orDie);
          return exit(0);
        }),
    });
    return yield* checkReleaseAvailability({
      version: kl42Version,
      platform: "linux",
      arch: "x64",
      fs,
      path,
      runner,
      httpClient: HttpClient.make(() => Effect.die("a private release never comes over HTTP")),
    }).pipe(Effect.provideService(HostProcess.Environment, env));
  });

  it.effect.each([
    ["available", { checksums: `${"0".repeat(64)}  ${archive}\n` }, {}],
    ["unpublished", { checksums: `${"0".repeat(64)}  other.tar.gz\n` }, {}],
    ["unpublished", { checksums: `${"0".repeat(64)}  ${archive}\n` }, { assets: [] }],
    ["unpublished", { stderr: "release not found" }, {}],
    // gh names a release in a repository it cannot read "not found" too.
    ["blocked", { stderr: "release not found" }, { canList: false }],
    ["blocked", { stderr: "HTTP 401: Bad credentials" }, {}],
    ["blocked", { stderr: "" }, { env: {} }],
    ["unknown", { stderr: "network error" }, {}],
  ] as const)("reports %s for %j %j", ([status, download, host]) =>
    check(download, host).pipe(
      Effect.map((result) => assert.equal(result.status, status)),
      Effect.provide(NodeServices.layer),
    ),
  );
});
