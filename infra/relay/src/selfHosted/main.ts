// @effect-diagnostics-next-line nodeBuiltinImport:off -- NodeHttpServer uses a Node server for listener timeouts.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  WS_CONNECT_PASSWORD_MAX_BYTES,
  WsConnectNewPassword,
  WsConnectUsername,
} from "@t3tools/contracts/wsConnectAuth";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as NetAddress from "effect/net/NetAddress";

import * as RelayDb from "../db.ts";
import * as TeamHostAccessApi from "../team-hosts/TeamHostAccessApi.ts";
import * as TeamHostSigning from "../team-hosts/TeamHostSigning.ts";
import { pruneExpiredAuditEvents } from "./AuditRecord.ts";
import * as Database from "./Database.ts";
import { makeSelfHostedRoutes } from "./http.ts";
import * as LocalAuth from "./LocalAuth.ts";

const usage =
  "Usage: serve | migrate | (bootstrap-admin | reset-admin-password) <username> --password-stdin";
const stdinContract = "Pass one UTF-8 password line on stdin from a pipe or redirected input.";
const databaseUrlError =
  "Set WS_CONNECT_DATABASE_URL to an explicit postgres:// or postgresql:// URL.";

const isNewPassword = Schema.is(WsConnectNewPassword);
const isUsername = Schema.is(WsConnectUsername);

class CommandError extends Schema.TaggedError<CommandError>()("CommandError", {
  message: Schema.String,
}) {}

const databaseUrl = Effect.gen(function* () {
  const secret = yield* Config.Redacted("WS_CONNECT_DATABASE_URL").pipe(
    Effect.mapError(() => new CommandError({ message: databaseUrlError })),
  );
  const raw = Redacted.value(secret);
  if (!URL.canParse(raw)) return yield* new CommandError({ message: databaseUrlError });
  const { protocol, hostname, pathname, username, hash } = new URL(raw);
  if (
    !["postgresql:", "postgres:"].includes(protocol) ||
    !hostname ||
    pathname.length <= 1 ||
    !username ||
    hash
  ) {
    return yield* new CommandError({ message: databaseUrlError });
  }
  return secret;
});

const migrate = Database.migrate.pipe(
  Effect.mapError(
    () =>
      new CommandError({
        message:
          "WS Connect database migration failed. Check the database connection, permissions and migration history.",
      }),
  ),
);

const readAdminPassword = Effect.fn("wsConnect.cli.readAdminPassword")(function* () {
  const stdio = yield* Stdio.Stdio;
  if (yield* stdio.stdinIsTerminal) return yield* new CommandError({ message: stdinContract });
  const limit = WS_CONNECT_PASSWORD_MAX_BYTES + 2;
  const { bytes, used } = yield* Stream.runFoldEffect(
    stdio.stdin,
    () => ({ bytes: new Uint8Array(limit), used: 0 }),
    (state, chunk) => {
      if (state.used + chunk.byteLength > limit) {
        return Effect.fail(new CommandError({ message: stdinContract }));
      }
      state.bytes.set(chunk, state.used);
      state.used += chunk.byteLength;
      return Effect.succeed(state);
    },
  ).pipe(Effect.mapError(() => new CommandError({ message: stdinContract })));
  const line = yield* Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, used)),
    catch: () => new CommandError({ message: stdinContract }),
  });
  bytes.fill(0);
  const password = line.replace(/\r?\n$/u, "");
  if (/[\r\n]/u.test(password)) return yield* new CommandError({ message: stdinContract });
  if (!isNewPassword(password)) {
    return yield* new CommandError({
      message: "Use at least 12 Unicode characters and at most 256 UTF-8 bytes.",
    });
  }
  return Redacted.make(password);
});

const manageAdmin = Effect.fn("wsConnect.cli.manageAdmin")(function* (
  action: "bootstrap-admin" | "reset-admin-password",
  username: string,
) {
  if (!isUsername(username)) {
    return yield* new CommandError({
      message: "Use a lowercase WS Connect username of 3 to 64 characters.",
    });
  }
  const url = yield* databaseUrl;
  const password = yield* readAdminPassword();
  const bootstrap = action === "bootstrap-admin";
  yield* migrate.pipe(
    Effect.andThen(
      Effect.gen(function* () {
        const auth = yield* LocalAuth.LocalAuth;
        const update = bootstrap
          ? auth.bootstrapAdmin({ username, password }).pipe(Effect.asVoid)
          : auth.resetAdminPassword({ username, password });
        yield* update.pipe(
          Effect.mapError(
            (error) =>
              new CommandError({
                message:
                  error._tag === "LocalAuthError" && error.code === "bootstrap_already_completed"
                    ? "WS Connect already has a bootstrap admin."
                    : bootstrap
                      ? "WS Connect admin bootstrap failed."
                      : "WS Connect administrator password reset failed.",
              }),
          ),
        );
        yield* Effect.logInfo(
          bootstrap ? "WS Connect admin created" : "WS Connect administrator password reset",
        );
      }),
    ),
    Effect.provide(LocalAuth.layer.pipe(Layer.provideMerge(Database.layer(url)))),
  );
});

const serve = Effect.fn("wsConnect.cli.serve")(function* () {
  const host = yield* Config.String("WS_CONNECT_HOST").pipe(Config.withDefault("127.0.0.1"));
  const port = yield* Config.Port("WS_CONNECT_PORT").pipe(Config.withDefault(8788));
  if (!host.trim())
    return yield* new CommandError({ message: "WS_CONNECT_HOST must name a listen address." });
  const proxy = yield* Config.option(Config.String("WS_CONNECT_TRUSTED_PROXY_IP"));
  const trustedProxy = yield* Option.match(proxy, {
    onNone: () => Effect.undefined,
    onSome: (value) => {
      const parsed = NetAddress.ipFromString(value);
      return Result.isSuccess(parsed)
        ? Effect.succeed(NetAddress.toCanonical(parsed.success))
        : Effect.fail(
            new CommandError({
              message: "WS_CONNECT_TRUSTED_PROXY_IP must be a single IP address.",
            }),
          );
    },
  });
  const url = yield* databaseUrl;
  const http = NodeHttpServer.layer(
    () => {
      const server = NodeHttp.createServer({
        headersTimeout: 10_000,
        requestTimeout: 60_000,
        connectionsCheckingInterval: 1_000,
        maxHeaderSize: 8_192,
      });
      server.maxConnections = 128;
      return server;
    },
    { host, port },
  );
  const teamHostSigning = yield* TeamHostSigning.config.pipe(
    Effect.mapError(
      (error) =>
        new CommandError({
          message:
            error._tag === "TeamHostSigningConfigError"
              ? error.message
              : "WS Connect could not load Team Host signing configuration.",
        }),
    ),
  );
  return yield* migrate.pipe(
    Effect.andThen(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* RelayDb.RelayDb;
          yield* pruneExpiredAuditEvents(db).pipe(
            Effect.mapError(
              () => new CommandError({ message: "WS Connect audit cleanup failed." }),
            ),
          );
          const auth = yield* LocalAuth.LocalAuth;
          yield* auth.pruneExpiredSessions.pipe(
            Effect.catch(() => Effect.logError("WS Connect session cleanup failed")),
            Effect.repeat(Schedule.spaced("1 hour")),
            Effect.forkScoped,
          );
          return yield* Layer.launch(
            HttpRouter.serve(
              makeSelfHostedRoutes({
                teamHostRoutes:
                  teamHostSigning && TeamHostAccessApi.layerConfigured(teamHostSigning),
                trustedProxy,
              }),
              { disableLogger: true },
            ).pipe(Layer.provide(http)),
          ).pipe(
            Effect.mapError(
              (error) =>
                new CommandError({
                  message:
                    error._tag === "TeamHostSigningConfigError"
                      ? error.message
                      : "WS Connect could not start the HTTP listener.",
                }),
            ),
          );
        }),
      ),
    ),
    Effect.provide(LocalAuth.layer.pipe(Layer.provideMerge(Database.layer(url)))),
  );
});

const command = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  const args = yield* stdio.args;
  if (args.length === 1 && args[0] === "serve") return yield* serve();
  if (args.length === 1 && args[0] === "migrate") {
    const url = yield* databaseUrl;
    yield* migrate.pipe(Effect.provide(Database.layer(url)));
    return yield* Effect.logInfo("WS Connect database migrations applied");
  }
  const action = args[0];
  const adminArgs = args[1] === "--" ? args.slice(2) : args.slice(1);
  const [username, passwordFlag] = adminArgs;
  if (
    (action === "bootstrap-admin" || action === "reset-admin-password") &&
    adminArgs.length === 2 &&
    username &&
    passwordFlag === "--password-stdin"
  ) {
    return yield* manageAdmin(action, username);
  }
  return yield* new CommandError({ message: usage });
});

NodeRuntime.runMain(
  command.pipe(
    Effect.tapError((error) =>
      Effect.logError(
        error._tag === "CommandError"
          ? error.message
          : "WS Connect configuration or storage initialization failed.",
      ),
    ),
    Effect.onExit((exit) =>
      exit._tag === "Failure" && Cause.hasDies(exit.cause)
        ? Effect.logError("WS Connect stopped after an unexpected runtime failure.")
        : Effect.void,
    ),
    Effect.provide(Layer.merge(NodeServices.layer, Logger.layer([Logger.consoleJson]))),
  ),
  { disableErrorReporting: true },
);
