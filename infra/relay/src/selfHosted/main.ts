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
import * as NetAddress from "effect/net/NetAddress";

import * as TeamHostAccessApi from "../team-hosts/TeamHostAccessApi.ts";
import * as TeamHostSigning from "../team-hosts/TeamHostSigning.ts";
import * as Database from "./Database.ts";
import { startSelfHostedServer } from "./http.ts";
import * as LocalAuth from "./LocalAuth.ts";
import * as VaultApi from "./VaultApi.ts";
import * as VaultKeyring from "./VaultKeyring.ts";
import * as VaultRecovery from "./VaultRecovery.ts";
import * as VaultState from "./VaultState.ts";
import { adminPasswordRecoveryMessage } from "./adminPasswordRecoveryMessage.ts";

const usage = [
  "Usage: serve | migrate | {bootstrap-admin|reset-admin-password} <username> --password-stdin",
  "vault-provision prepare --out-ring FILE --out-canary FILE",
  "vault-provision activate --ring-file FILE --canary-file FILE --operator LABEL",
  "vault-verify",
  "vault-recover-account <username> --password-stdin --operator LABEL",
  "vault-team-recover <teamId> <username> --role <admin|member> --operator LABEL",
  "vault-reconcile --plan-file FILE --operator LABEL [--confirm-digest sha256:DIGEST]",
  "vault-exit-recovery --operator LABEL",
  "vault-enable-exception --operator LABEL",
  "vault-disable --operator LABEL",
].join("\n");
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

const migrate = Database.migrateAsOwner.pipe(
  Effect.mapError(
    (error) =>
      new CommandError({
        message:
          error._tag === "DatabasePreflightError"
            ? error.message
            : "WS Connect database migration failed. Check the database connection, permissions and migration history.",
      }),
  ),
);

function databasePreflightError(
  error: { readonly _tag: string; readonly message?: string },
  fallback = "WS Connect could not verify the relay database. Check the connection and migration files.",
) {
  return new CommandError({
    message: error._tag === "DatabasePreflightError" && error.message ? error.message : fallback,
  });
}

const explicitDatabaseTarget = Effect.fn("wsConnect.cli.explicitDatabaseTarget")(function* (
  url: Redacted.Redacted<string>,
) {
  const { database, role } = yield* Effect.try({
    try: () => Database.parseDatabaseConnection(Redacted.value(url)),
    catch: (error) =>
      Database.isDatabasePreflightError(error)
        ? databasePreflightError(error)
        : new CommandError({ message: databaseUrlError }),
  });
  return { database, role };
});

const quarantineCommand = Effect.fn("wsConnect.cli.quarantineCommand")(function* (
  action: "migrate" | "restore-fence" | "check-quarantine",
  database: string,
) {
  const url = yield* databaseUrl;
  const { role } = yield* explicitDatabaseTarget(url);
  const target = { database, role };
  yield* Effect.gen(function* () {
    if (action === "migrate") return yield* Database.migrateQuarantine(target);
    if (action === "restore-fence") return yield* VaultRecovery.fenceQuarantine(target);
    return yield* Database.assertQuarantineDatabase(target, true);
  }).pipe(
    Effect.provide(Database.layer(url, 1)),
    Effect.mapError((error) =>
      databasePreflightError(
        error,
        action === "check-quarantine"
          ? "WS Connect could not connect to or verify the quarantine database. Check PostgreSQL login, connection and TLS settings."
          : undefined,
      ),
    ),
  );
});

const checkServingDatabase = Database.assertServingDatabase().pipe(
  Effect.mapError(databasePreflightError),
);

const vaultPaths = Effect.gen(function* () {
  const liveFile = yield* Config.option(Config.String("WS_CONNECT_VAULT_KEY_FILE"));
  const signerFile = yield* Config.option(Config.String("WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE"));
  return {
    liveFile: Option.getOrUndefined(liveFile),
    signerFile: Option.getOrUndefined(signerFile),
  };
});

function vaultCommandError(error: { readonly _tag: string; readonly message?: string }) {
  if (error._tag === "LocalAuthError" && "code" in error) {
    switch (error.code) {
      case "user_not_found":
      case "user_disabled":
        return new CommandError({ message: "Vault recovery requires an active enabled account." });
      case "team_not_found":
        return new CommandError({ message: "No restored Team matches that ID." });
      case "last_team_admin":
        return new CommandError({
          message: "Retain another eligible Team administrator before demoting this member.",
        });
    }
  }
  const known =
    error._tag === "CommandError" ||
    error._tag === "VaultKeyringError" ||
    error._tag === "VaultStateError" ||
    error._tag === "VaultAuditError" ||
    error._tag === "VaultRecoveryError" ||
    error._tag === "VaultItemsError" ||
    error._tag === "DatabasePreflightError";
  return new CommandError({
    message:
      known && error.message
        ? error.message
        : "WS Connect could not verify or update Vault state. Check the database and retry.",
  });
}

const verifyVaultKey = Effect.gen(function* () {
  const { liveFile, signerFile } = yield* vaultPaths;
  const witness = yield* VaultState.verifyExceptionKey(liveFile, signerFile);
  const status =
    witness === undefined
      ? yield* VaultKeyring.verify(liveFile, signerFile)
      : { generation: witness.ring.generation.toString(), activeKeyId: witness.ring.activeKeyId };
  return { witness, status };
}).pipe(Effect.mapError(vaultCommandError));

const readPassword = Effect.fn("wsConnect.cli.readAdminPassword")(function* () {
  const stdio = yield* Stdio.Stdio;
  if (yield* stdio.stdinIsTerminal) return yield* new CommandError({ message: stdinContract });
  const limit = WS_CONNECT_PASSWORD_MAX_BYTES + 2;
  const { bytes, used } = yield* Stream.runFoldEffect(
    stdio.stdin,
    () => ({ bytes: new Uint8Array(limit), used: 0 }),
    (state, chunk) => {
      if (state.used + chunk.byteLength > limit) {
        state.bytes.fill(0);
        return Effect.fail(new CommandError({ message: stdinContract }));
      }
      state.bytes.set(chunk, state.used);
      state.used += chunk.byteLength;
      return Effect.succeed(state);
    },
  ).pipe(Effect.mapError(() => new CommandError({ message: stdinContract })));
  const line = yield* Effect.try({
    try: () => {
      try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          bytes.subarray(0, used),
        );
      } finally {
        bytes.fill(0);
      }
    },
    catch: () => new CommandError({ message: stdinContract }),
  });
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
  const password = yield* readPassword();
  const bootstrap = action === "bootstrap-admin";
  const recoveryTarget = bootstrap
    ? undefined
    : Option.getOrUndefined(yield* explicitDatabaseTarget(url).pipe(Effect.option));
  yield* Database.assertMigrationLedger().pipe(
    Effect.mapError(databasePreflightError),
    Effect.andThen(
      Effect.gen(function* () {
        const auth = yield* LocalAuth.LocalAuth;
        const update = bootstrap
          ? auth.bootstrapAdmin({ username, password }).pipe(Effect.asVoid)
          : auth.resetAdminPassword({ username, password }, recoveryTarget);
        yield* update.pipe(
          Effect.mapError((error) => {
            if (!bootstrap) {
              return new CommandError({ message: adminPasswordRecoveryMessage(error) });
            }
            return new CommandError({
              message:
                error._tag === "LocalAuthError" && error.code === "bootstrap_already_completed"
                  ? "WS Connect already has a bootstrap admin."
                  : "WS Connect admin bootstrap failed.",
            });
          }),
        );
        yield* Effect.logInfo(
          bootstrap
            ? "WS Connect admin created"
            : "WS Connect administrator password reset and sessions revoked",
        );
      }),
    ),
    Effect.provide(LocalAuth.layer.pipe(Layer.provideMerge(Database.layer(url, 1)))),
  );
});

const trustedProxyAddress = Effect.gen(function* () {
  const proxy = yield* Config.option(Config.String("WS_CONNECT_TRUSTED_PROXY_IP"));
  return yield* Option.match(proxy, {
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
});

const requireVaultTransport = Effect.fn("wsConnect.cli.requireVaultTransport")(function* (
  trustedProxy: NetAddress.IpAddress | undefined,
) {
  if (!trustedProxy) {
    return yield* new CommandError({
      message: "Set WS_CONNECT_TRUSTED_PROXY_IP to the approved Vault TLS proxy's IP address.",
    });
  }
  const origins = yield* Config.String("WS_CONNECT_VAULT_ALLOWED_ORIGINS").pipe(
    Config.withDefault(""),
  );
  const allowedOrigins = origins === "" ? [] : origins.split(",");
  if (allowedOrigins.some((origin) => !VaultApi.isVaultWebOrigin(origin) || origin.includes("'"))) {
    return yield* new CommandError({
      message: "Use comma-separated canonical HTTPS origins in WS_CONNECT_VAULT_ALLOWED_ORIGINS.",
    });
  }
  const installedAppOrigin = Option.getOrUndefined(
    yield* Config.option(Config.String("WS_CONNECT_VAULT_INSTALLED_APP_ORIGIN")),
  );
  if (installedAppOrigin !== undefined && installedAppOrigin !== VaultApi.vaultInstalledAppOrigin) {
    return yield* new CommandError({
      message:
        "Use t3code://app in WS_CONNECT_VAULT_INSTALLED_APP_ORIGIN only for the approved installed app.",
    });
  }
  return { allowedOrigins, ...(installedAppOrigin === undefined ? {} : { installedAppOrigin }) };
});

const serve = Effect.fn("wsConnect.cli.serve")(function* () {
  const host = yield* Config.String("WS_CONNECT_HOST").pipe(Config.withDefault("127.0.0.1"));
  const port = yield* Config.Port("WS_CONNECT_PORT").pipe(Config.withDefault(8788));
  if (!host.trim())
    return yield* new CommandError({ message: "WS_CONNECT_HOST must name a listen address." });
  const trustedProxy = yield* trustedProxyAddress;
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
  return yield* checkServingDatabase.pipe(
    Effect.andThen(
      Effect.scoped(
        Effect.gen(function* () {
          const { witness } = yield* verifyVaultKey;
          const vault =
            witness === undefined
              ? undefined
              : {
                  ...witness,
                  authority: {},
                  ...(yield* requireVaultTransport(trustedProxy)),
                };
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
          const auth = yield* LocalAuth.LocalAuth;
          yield* startSelfHostedServer(http, {
            teamHostRoutes: teamHostSigning && TeamHostAccessApi.layerConfigured(teamHostSigning),
            trustedProxy,
            ...(vault === undefined ? {} : { vault }),
          }).pipe(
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
          yield* auth.pruneExpiredSessions.pipe(
            Effect.catch(() => Effect.logError("WS Connect session cleanup failed")),
            Effect.repeat(Schedule.spaced("1 hour")),
            Effect.forkScoped,
          );
          return yield* Effect.never;
        }),
      ),
    ),
    Effect.provide(LocalAuth.layer.pipe(Layer.provideMerge(Database.layer(url)))),
  );
});

function exactFlags(args: readonly string[], names: readonly string[]) {
  if (args.length !== names.length * 2) return undefined;
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index]!;
    const value = args[index + 1]!;
    if (!names.includes(name) || values.has(name) || !value || value.startsWith("--"))
      return undefined;
    values.set(name, value);
  }
  return values;
}

const provision = Effect.fn("wsConnect.cli.provisionVault")(function* (args: readonly string[]) {
  const [phase, ...rest] = args;
  if (phase === "prepare") {
    const flags = exactFlags(rest, ["--out-ring", "--out-canary"]);
    if (flags) {
      const paths = yield* vaultPaths;
      const status = yield* VaultKeyring.prepare({
        ...paths,
        ringFile: flags.get("--out-ring")!,
        canaryFile: flags.get("--out-canary")!,
      }).pipe(Effect.mapError(vaultCommandError));
      return yield* Effect.logInfo("WS Connect Vault key prepared", status);
    }
  }
  if (phase === "activate") {
    const flags = exactFlags(rest, ["--ring-file", "--canary-file", "--operator"]);
    if (flags) {
      const paths = yield* vaultPaths;
      const url = yield* databaseUrl;
      const status = yield* checkServingDatabase.pipe(
        Effect.andThen(
          VaultKeyring.activate({
            ...paths,
            ringFile: flags.get("--ring-file")!,
            canaryFile: flags.get("--canary-file")!,
            operatorLabel: flags.get("--operator")!,
          }).pipe(Effect.mapError(vaultCommandError)),
        ),
        Effect.provide(Database.layer(url)),
      );
      return yield* Effect.logInfo("WS Connect Vault key activated", status);
    }
  }
  return yield* new CommandError({ message: usage });
});

const runRecovery = Effect.fn("wsConnect.cli.runRecovery")(function* <
  A,
  E extends { readonly _tag: string; readonly message?: string },
  R,
>(use: (target: Database.DatabaseTarget) => Effect.Effect<A, E, R>) {
  const url = yield* databaseUrl;
  const target = yield* explicitDatabaseTarget(url);
  return yield* use(target).pipe(
    Effect.provide(LocalAuth.layer.pipe(Layer.provideMerge(Database.layer(url, 1)))),
    Effect.mapError(vaultCommandError),
  );
});

type RecoveryAction =
  | "vault-recover-account"
  | "vault-team-recover"
  | "vault-reconcile"
  | "vault-exit-recovery";

const recovery = Effect.fn("wsConnect.cli.recovery")(function* (
  action: RecoveryAction,
  args: ReadonlyArray<string>,
) {
  if (action === "vault-recover-account") {
    const [username, passwordFlag] = args;
    const operatorLabel = exactFlags(args.slice(2), ["--operator"])?.get("--operator");
    if (username && isUsername(username) && passwordFlag === "--password-stdin" && operatorLabel) {
      yield* runRecovery((target) =>
        readPassword().pipe(
          Effect.flatMap((password) =>
            VaultRecovery.recoverAccount({ target, username, password, operatorLabel }),
          ),
        ),
      );
      return yield* Effect.logInfo("WS Connect Vault account recovered");
    }
  }
  if (action === "vault-team-recover") {
    const [teamId, username] = args;
    const flags = exactFlags(args.slice(2), ["--role", "--operator"]);
    const operatorLabel = flags?.get("--operator");
    const role = flags?.get("--role");
    if (teamId && username && operatorLabel && (role === "admin" || role === "member")) {
      const changed = yield* runRecovery((target) =>
        VaultRecovery.recoverTeam({ target, teamId, username, role, operatorLabel }),
      );
      return yield* Effect.logInfo(
        changed
          ? "WS Connect Vault Team member recovered"
          : "WS Connect Vault Team membership already matches",
      );
    }
  }
  if (action === "vault-reconcile") {
    const flags = exactFlags(
      args,
      args.length === 4
        ? ["--plan-file", "--operator"]
        : ["--plan-file", "--operator", "--confirm-digest"],
    );
    const operatorLabel = flags?.get("--operator");
    const planFile = flags?.get("--plan-file");
    const confirmDigest = flags?.get("--confirm-digest");
    if (
      operatorLabel &&
      planFile &&
      (confirmDigest === undefined || /^sha256:[0-9a-f]{64}$/u.test(confirmDigest))
    ) {
      const result = yield* runRecovery((target) =>
        VaultRecovery.reconcile({ target, planFile, operatorLabel, confirmDigest }),
      );
      return yield* Effect.logInfo("WS Connect Vault reconciliation", result);
    }
  }
  if (action === "vault-exit-recovery") {
    const operatorLabel = exactFlags(args, ["--operator"])?.get("--operator");
    if (operatorLabel) {
      const paths = yield* vaultPaths;
      const result = yield* runRecovery((target) =>
        VaultRecovery.exitRecovery({
          target,
          operatorLabel,
          ...paths,
        }),
      );
      return yield* Effect.logInfo("WS Connect Vault recovery exit committed", result);
    }
  }
  return yield* new CommandError({ message: usage });
});

const changeVaultMode = Effect.fn("wsConnect.cli.changeVaultMode")(function* (
  action: "vault-enable-exception" | "vault-disable",
  args: ReadonlyArray<string>,
) {
  const operatorLabel = exactFlags(args, ["--operator"])?.get("--operator");
  if (!operatorLabel) return yield* new CommandError({ message: usage });
  if (action === "vault-enable-exception") {
    yield* requireVaultTransport(yield* trustedProxyAddress);
  }
  const paths = yield* vaultPaths;
  const result = yield* runRecovery((target) =>
    VaultRecovery.changeMode({
      target,
      operatorLabel,
      command: action === "vault-enable-exception" ? "enable" : "disable",
      ...paths,
    }),
  );
  yield* Effect.logInfo("WS Connect Vault mode committed", result);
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
  const commandArgs = args[1] === "--" ? args.slice(2) : args.slice(1);
  if (
    (action === "migrate" || action === "restore-fence" || action === "check-quarantine") &&
    commandArgs.length === 2 &&
    commandArgs[0] === "--quarantine-database" &&
    commandArgs[1]
  ) {
    return yield* quarantineCommand(action, commandArgs[1]);
  }
  if (action === "vault-provision") return yield* provision(commandArgs);
  if (action === "vault-enable-exception" || action === "vault-disable") {
    return yield* changeVaultMode(action, commandArgs);
  }
  if (
    action === "vault-recover-account" ||
    action === "vault-team-recover" ||
    action === "vault-reconcile" ||
    action === "vault-exit-recovery"
  ) {
    return yield* recovery(action, commandArgs);
  }
  if (action === "vault-verify" && commandArgs.length === 0) {
    const url = yield* databaseUrl;
    const { status } = yield* checkServingDatabase.pipe(
      Effect.andThen(verifyVaultKey),
      Effect.provide(Database.layer(url)),
    );
    return yield* Effect.logInfo("WS Connect Vault key verified", status);
  }
  const [username, passwordFlag] = commandArgs;
  if (
    (action === "bootstrap-admin" || action === "reset-admin-password") &&
    commandArgs.length === 2 &&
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
        error._tag === "CommandError" || Database.isDatabasePreflightError(error)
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
