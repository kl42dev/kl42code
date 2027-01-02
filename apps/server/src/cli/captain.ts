import { AuthStandardClientScopes, type CaptainReleaseResult } from "@t3tools/contracts";
import { CLI_NAME } from "@t3tools/shared/brand";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";

import * as ServerConfig from "../config.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as RunningServer from "./runningServer.ts";

export class CaptainReleaseNeedsAllError extends Schema.TaggedError<CaptainReleaseNeedsAllError>()(
  "CaptainReleaseNeedsAllError",
  {},
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `This ends every captain. Run \`${CLI_NAME} captain release --all\` to confirm.`;
  }
}

export class CaptainServerNotRunningError extends Schema.TaggedError<CaptainServerNotRunningError>()(
  "CaptainServerNotRunningError",
  { baseDir: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `No running T3 Code server uses ${this.baseDir}, so nothing was changed. Start this version of T3 Code, then retry before you downgrade.`;
  }
}

export class CaptainReleaseIncompleteError extends Schema.TaggedError<CaptainReleaseIncompleteError>()(
  "CaptainReleaseIncompleteError",
  { failed: Schema.Array(Schema.Struct({ title: Schema.String, reason: Schema.String })) },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    const lines = this.failed.map(({ title, reason }) => `  ${title}: ${reason}`);
    return ["Do not downgrade yet. These threads are still captains:", ...lines].join("\n");
  }
}

const isCaptainCliError = Schema.is(
  Schema.Union([
    CaptainReleaseNeedsAllError,
    CaptainServerNotRunningError,
    CaptainReleaseIncompleteError,
  ]),
);

/** What the command prints, or why it is not safe to downgrade yet. */
export const reportCaptainRelease = Effect.fn("cli.captain.report")(function* ({
  released,
  failed,
}: CaptainReleaseResult) {
  for (const { title } of released) yield* Console.log(`Released ${title}`);
  if (failed.length > 0) return yield* new CaptainReleaseIncompleteError({ failed });
  yield* Console.log(
    released.length === 0
      ? "No thread is a captain."
      : "No thread is a captain anymore. The threads they took over are back in your lists.",
  );
});

const captainReleaseCommand = Command.make("release", {
  ...projectLocationFlags,
  all: Flag.Boolean("all").pipe(
    Flag.withDescription("End every captain."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "End captains and give back the threads they took over. Run it before you downgrade to a version without captains.",
  ),
  Command.withHandler(
    Effect.fn("cli.captain.release")(
      function* (flags) {
        if (!flags.all) return yield* new CaptainReleaseNeedsAllError({});
        const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel);
        const result = yield* RunningServer.changeState({
          scopes: AuthStandardClientScopes,
          viaServer: (client) => client.orchestration.releaseCaptains({ headers: {} }),
          // Ending a captain is a command of the orchestrator, which only the server runs.
          locally: Effect.fail(new CaptainServerNotRunningError({ baseDir: config.baseDir })),
        }).pipe(
          Effect.provide(
            ServerConfig.layer(config).pipe(
              Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
            ),
          ),
        );
        yield* reportCaptainRelease(result);
      },
      Effect.tapError((error) =>
        isCaptainCliError(error) ? Console.error(error.message) : Effect.void,
      ),
    ),
  ),
);

export const captainCommand = Command.make("captain").pipe(
  Command.withDescription("Manage captains, the threads that run other threads for you."),
  Command.withSubcommands([captainReleaseCommand]),
);
