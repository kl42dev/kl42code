import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import {
  newestWsReleaseVersion,
  usesWsReleaseSource,
  wsReleaseFailureReason,
} from "./wsReleaseSource.ts";

const wsVersion = "0.1.10-nightly.20261114.ws-900008.3";

describe("usesWsReleaseSource", () => {
  it("routes a WS target or a WS build to the private releases", () => {
    assert.isTrue(usesWsReleaseSource(wsVersion, "0.1.9"));
    assert.isTrue(usesWsReleaseSource("0.1.11-nightly.20261120.4800", wsVersion));
    assert.isFalse(usesWsReleaseSource("0.1.11-nightly.20261120.4800", "0.1.9"));
    assert.isFalse(usesWsReleaseSource("0.1.9", "0.1.9"));
  });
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

const listingRunner = (stdout: string) =>
  ProcessRunner.ProcessRunner.of({
    run: (input) =>
      input.command === "gh" && input.args.includes("klukacin/t3code-ws-releases")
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
            { tagName: "0.1.8-nightly.20261109.ws-900002.1" },
          ]),
        ),
      );
      assert.equal(newest, wsVersion);
      const none = yield* newestWsReleaseVersion(
        listingRunner(JSON.stringify([{ tagName: "ws-channel" }])),
      ).pipe(Effect.flip);
      assert.include(none.reason, "No WS release is published");
    }),
  );
});
