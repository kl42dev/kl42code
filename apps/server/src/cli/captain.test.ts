import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { Command } from "effect/cli";
import * as TestConsole from "effect/testing/TestConsole";

import { cli } from "../binCli.ts";
import { reportCaptainRelease } from "./captain.ts";

const layer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer);

it.effect("changes nothing without --all, or without a running server to apply it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-captain-cli-" });
    const release = (...args: ReadonlyArray<string>) =>
      Command.runWith(cli, { version: "0.0.0" })([
        "captain",
        "release",
        ...args,
        "--base-dir",
        baseDir,
      ]).pipe(Effect.flip, Effect.map(String));
    assert.include(yield* release(), "CaptainReleaseNeedsAllError");
    assert.include(yield* release("--all"), "CaptainServerNotRunningError");
    const printed = (yield* TestConsole.errorLines).join("\n");
    assert.include(printed, "captain release --all");
    assert.include(printed, "nothing was changed");
  }).pipe(Effect.provide(layer)),
);

it.effect("fails while a captain is left, so a script stops before the downgrade", () =>
  Effect.gen(function* () {
    const released = [{ threadId: ThreadId.make("one"), title: "Release" }];
    yield* reportCaptainRelease({ released, failed: [] });
    const failed = [{ threadId: ThreadId.make("two"), title: "Docs", reason: "It is running." }];
    const error = yield* reportCaptainRelease({ released, failed }).pipe(Effect.flip);
    assert.include(error.message, "Do not downgrade yet");
    assert.include(error.message, "Docs: It is running.");
  }),
);
