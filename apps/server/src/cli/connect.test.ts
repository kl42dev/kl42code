// @effect-diagnostics nodeBuiltinImport:off - CLI integration exercises the Node HTTP boundary.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as RelayClient from "@t3tools/shared/relayClient";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import { acquireLayoutLock, SecretStoreLockError } from "../auth/SecretStoreLock.ts";
import {
  acquireIsolatedHomeFixture,
  makeIsolatedServerConfig,
} from "../auth/secretStoreIsolation.testkit.ts";
import { makeCli } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import { CLOUD_CLI_DESIRED_LINK_SECRET } from "../cloud/CliState.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINKED_USER_ID,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
} from "../cloud/config.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import {
  acquireRelayClientForLink,
  linkEnvironmentForConnect,
  makeCloudCliStorageLayer,
  waitForReachability,
} from "./connect.ts";
import { resolveHostCliCommand } from "./invocation.ts";

const managedExecutable = {
  status: "available",
  executablePath: "/tmp/cloudflared",
  source: "managed",
  version: RelayClient.CLOUDFLARED_VERSION,
} as const;

it.effect("does not install the relay client when the user declines the managed download", () =>
  Effect.gen(function* () {
    let installCalls = 0;
    const result = yield* acquireRelayClientForLink(
      {
        resolve: Effect.succeed({
          status: "missing",
          version: RelayClient.CLOUDFLARED_VERSION,
        }),
        install: Effect.sync(() => {
          installCalls += 1;
          return managedExecutable;
        }),
        installWithProgress: () =>
          Effect.sync(() => {
            installCalls += 1;
            return managedExecutable;
          }),
        pruneManagedVersions: Effect.void,
      },
      () => Effect.succeed(false),
      () => Effect.void,
    );

    assert.isTrue(Option.isNone(result));
    assert.equal(installCalls, 0);
  }),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 connect next steps",
  (it) => {
    it.effect.each([
      { subcommand: "status", hint: "connect link" },
      { subcommand: "publish", hint: "connect login" },
    ])("t3 connect $subcommand names `t3 $hint` with --base-dir", ({ subcommand, hint }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connect-hint-test-" });

        yield* Command.runWith(makeCli({ cloudEnabled: true }), { version: "0.0.0" })([
          "connect",
          subcommand,
          "--base-dir",
          baseDir,
        ]);

        const { command } = yield* resolveHostCliCommand(hint, ["--base-dir", baseDir]);
        assert.include((yield* TestConsole.logLines).join("\n"), `\`${command}\``);
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      ),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 connect unlink and status",
  (it) => {
    const runConnect = (
      recordedPid: number,
      options?: {
        readonly portFreed?: boolean;
        readonly command?: "unlink" | "status";
        readonly linkMode?: "managed" | "publish_only";
        /** Linked from desktop, web, or mobile: no CLI-desired link is stored. */
        readonly linkedByApp?: boolean;
      },
    ) =>
      Effect.gen(function* () {
        const requests: Array<string> = [];
        const warnings: Array<string> = [];
        const server = yield* Effect.acquireRelease(
          Effect.callback<NodeHttp.Server>((resume) => {
            const listening = NodeHttp.createServer((request, response) => {
              requests.push(`${request.method} ${request.url}`);
              response.writeHead(200, { "content-type": "application/json" });
              response.end(
                JSON.stringify(
                  request.url === "/api/connect/reachability"
                    ? {
                        status: "reachable",
                        checkedAt: "2026-01-01T00:00:00.000Z",
                        readyConnections: 1,
                        protocol: "quic",
                      }
                    : { ok: true, endpointRuntimeStatus: null },
                ),
              );
            });
            listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
          }),
          (listening) => Effect.sync(() => listening.close()),
        );
        const address = server.address();
        if (address === null || typeof address === "string") {
          return yield* Effect.die(new Error("Expected a TCP address"));
        }
        if (options?.portFreed) {
          yield* Effect.callback<void>((resume) => {
            server.close(() => resume(Effect.void));
          });
        }

        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connect-unlink-test-" });
        if (recordedPid === process.pid) {
          yield* fs.makeDirectory(`${baseDir}/userdata`, { recursive: true });
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA journal_mode = WAL;`;
            yield* runMigrations();
          }).pipe(
            Effect.provide(
              NodeSqliteClient.layer({ filename: `${baseDir}/userdata/statev2.sqlite` }),
            ),
          );
        }
        const state = yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: address.port,
        });
        yield* persistServerRuntimeState({
          path: `${baseDir}/userdata/server-runtime.json`,
          state: { ...state, pid: recordedPid },
        });
        if (options?.command === "status") {
          // Status asks the server for reachability only for a managed link.
          yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true, mode: 0o700 });
          yield* options.linkedByApp
            ? Effect.all([
                fs.writeFileString(
                  `${baseDir}/userdata/secrets/${CLOUD_LINKED_USER_ID}.bin`,
                  "user_app_linked",
                ),
                fs.writeFileString(
                  `${baseDir}/userdata/secrets/${CLOUD_ENDPOINT_RUNTIME_CONFIG}.bin`,
                  "{}",
                ),
                fs.writeFileString(
                  `${baseDir}/userdata/secrets/${RELAY_ENVIRONMENT_CREDENTIAL_SECRET}.bin`,
                  "relay_credential",
                ),
              ])
            : fs.writeFileString(
                `${baseDir}/userdata/secrets/${CLOUD_CLI_DESIRED_LINK_SECRET}.bin`,
                options.linkMode ?? "managed",
              );
        }

        yield* Command.runWith(makeCli({ cloudEnabled: true }), { version: "0.0.0" })([
          "connect",
          options?.command ?? "unlink",
          "--base-dir",
          baseDir,
        ]).pipe(
          // TestConsole has no reader for Console.warn.
          Effect.updateService(Console.Console, (console) => ({
            ...console,
            warn: (...args: ReadonlyArray<unknown>) => {
              warnings.push(args.join(" "));
            },
          })),
        );

        return { requests, warnings, printed: (yield* TestConsole.logLines).join("\n") };
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

    // Above Linux's PID ceiling, as in pair.test.ts: no process can hold it.
    const deadPid = 4_194_305;

    it.effect("does not tell the user to restart a server that is gone", () =>
      Effect.gen(function* () {
        const { printed, warnings } = yield* runConnect(deadPid, { portFreed: true });

        assert.include(printed, "T3 Connect is disabled locally.");
        assert.notInclude(warnings.join("\n"), "Restart that server");
      }),
    );

    it.effect("warns that a server that is gone may have left its connector running", () =>
      Effect.gen(function* () {
        const { warnings } = yield* runConnect(deadPid, { portFreed: true });

        assert.include(warnings.join("\n"), "its cloudflared process may still be running");
      }),
    );

    it.effect("does not send a token to whatever took over a dead server's port", () =>
      Effect.gen(function* () {
        const { requests } = yield* runConnect(deadPid);

        assert.deepEqual(requests, []);
      }),
    );

    it.effect("status does not send a token to whatever took over a dead server's port", () =>
      Effect.gen(function* () {
        const { requests } = yield* runConnect(deadPid, { command: "status" });

        assert.deepEqual(requests, []);
      }),
    );

    it.effect("status asks a running server to check reachability", () =>
      Effect.gen(function* () {
        const { requests } = yield* runConnect(process.pid, { command: "status" });

        assert.deepEqual(requests, ["POST /api/connect/reachability"]);
      }),
    );

    it.effect("status checks reachability for an environment linked from the app", () =>
      Effect.gen(function* () {
        const { requests, printed } = yield* runConnect(process.pid, {
          command: "status",
          linkedByApp: true,
        });

        assert.deepEqual(requests, ["POST /api/connect/reachability"]);
        assert.notInclude(printed, "Exposure: disabled");
        assert.notInclude(printed, "Authorization: missing");
        assert.notInclude(printed, "Next:");
      }),
    );

    it.effect("status does not report a publish-only link as exposed", () =>
      Effect.gen(function* () {
        const { printed } = yield* runConnect(process.pid, {
          command: "status",
          linkMode: "publish_only",
        });

        assert.include(printed, "Exposure: publish-only");
        assert.notInclude(printed, "Other devices can reach this machine");
      }),
    );

    it.effect("asks a running server to stop its tunnel", () =>
      Effect.gen(function* () {
        const { requests, printed, warnings } = yield* runConnect(process.pid);

        assert.deepEqual(requests, ["POST /api/connect/unlink"]);
        assert.include(printed, "T3 Connect is disabled locally.");
        assert.notInclude(warnings.join("\n"), "cloudflared process");
      }),
    );

    it.effect(
      "connect status on an absent home reports defaults without creating stateDir or coordination lock",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const fixture = yield* acquireIsolatedHomeFixture("t3-connect-status-fresh-");

          yield* Command.runWith(makeCli({ cloudEnabled: true }), { version: "0.0.0" })([
            "connect",
            "status",
            "--json",
            "--base-dir",
            fixture.baseDir,
          ]).pipe(
            Effect.provide(
              Layer.mergeAll(
                fixture.hostLayer,
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                Layer.fresh(TestConsole.layer),
              ),
            ),
          );

          assert.isFalse(yield* fs.exists(fixture.stateDir));
        }),
    );

    it.effect(
      "waitForReachability contends at request barrier through session revoke, releases during retry wait, and propagates later-phase fence",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const fixture = yield* acquireIsolatedHomeFixture("t3-connect-reachability-", {
            createStateDir: true,
          });
          const config = yield* makeIsolatedServerConfig(fixture);
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA journal_mode = WAL;`;
            yield* runMigrations();
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: config.dbPath })));
          const state = yield* makePersistedServerRuntimeState({
            config: { host: "127.0.0.1", devUrl: undefined },
            port: 3_773,
          });
          yield* persistServerRuntimeState({
            path: config.serverRuntimeStatePath,
            state: { ...state, ownerId: "live-server" },
          });

          const tick1Started = Promise.withResolvers<void>();
          const releaseTick1 = Promise.withResolvers<void>();
          let tickCount = 0;
          let exclusiveContendedAtRequest = false;
          let exclusiveSucceededAtRetryWait = false;

          const fetch: typeof globalThis.fetch = async () => {
            tickCount += 1;
            if (tickCount === 1) {
              try {
                const probe = acquireLayoutLock(fixture.stateDir, {
                  mode: "exclusive",
                  busyTimeoutMs: 0,
                  createIfMissing: false,
                });
                probe.release();
              } catch (error) {
                if (error instanceof SecretStoreLockError && error.reason === "busy") {
                  exclusiveContendedAtRequest = true;
                }
              }
              tick1Started.resolve();
              await releaseTick1.promise;
              return Response.json({
                status: "unreachable",
                checkedAt: "2026-01-01T00:00:00.000Z",
                cause: "connector_not_ready",
                reason: "Connector starting",
                hint: null,
                fix: "Wait a moment.",
              });
            }
            return Response.json({
              status: "reachable",
              checkedAt: "2026-01-01T00:00:05.000Z",
              readyConnections: 4,
              protocol: "quic",
            });
          };

          const storageLayer = makeCloudCliStorageLayer(config).pipe(
            Layer.provideMerge(ServerConfig.layer(config)),
          );

          const baseClock = yield* Clock.Clock;
          const clockWithRetryProbe = (onRetrySleep: Effect.Effect<void>): Clock.Clock => ({
            ...baseClock,
            sleep: (duration) =>
              Duration.equals(duration, Duration.seconds(5))
                ? onRetrySleep.pipe(Effect.andThen(baseClock.sleep(duration)))
                : baseClock.sleep(duration),
          });

          // Part A: contend during tick 1 request, succeed exclusive probe at retry-wait barrier, then succeed tick 2.
          const retryWaitReached = yield* Deferred.make<void>();
          const fiberA = yield* waitForReachability().pipe(
            Effect.provide(
              Layer.mergeAll(
                storageLayer,
                fixture.hostLayer,
                Layer.fresh(TestConsole.layer),
                FetchHttpClient.layer,
              ),
            ),
            Effect.provideService(FetchHttpClient.Fetch, fetch),
            Effect.provideService(
              Clock.Clock,
              clockWithRetryProbe(
                Effect.gen(function* () {
                  const lease = acquireLayoutLock(fixture.stateDir, {
                    mode: "exclusive",
                    busyTimeoutMs: 0,
                    createIfMissing: false,
                  });
                  lease.release();
                  exclusiveSucceededAtRetryWait = true;
                  yield* Deferred.succeed(retryWaitReached, undefined);
                }),
              ),
            ),
            Effect.forkChild,
          );

          yield* Effect.promise(() => tick1Started.promise);
          assert.isTrue(exclusiveContendedAtRequest);
          releaseTick1.resolve();
          yield* Deferred.await(retryWaitReached);
          assert.isTrue(exclusiveSucceededAtRetryWait);
          yield* TestClock.adjust(Duration.seconds(5));
          yield* Fiber.join(fiberA);
          assert.equal(tickCount, 2);

          // Part B: planting a restore journal at retry-wait barrier causes tick 2 to fail immediately with SecretStoreAdmissionError.
          const fencePlanted = yield* Deferred.make<void>();
          let bTicks = 0;
          const fetchB: typeof globalThis.fetch = async () => {
            bTicks += 1;
            return Response.json({
              status: "unreachable",
              checkedAt: "2026-01-01T00:00:00.000Z",
              cause: "connector_not_ready",
              reason: "Connector starting",
              hint: null,
              fix: "Wait a moment.",
            });
          };
          const fiberB = yield* waitForReachability().pipe(
            Effect.provide(
              Layer.mergeAll(
                storageLayer,
                fixture.hostLayer,
                Layer.fresh(TestConsole.layer),
                FetchHttpClient.layer,
              ),
            ),
            Effect.provideService(FetchHttpClient.Fetch, fetchB),
            Effect.provideService(
              Clock.Clock,
              clockWithRetryProbe(
                Effect.gen(function* () {
                  const lease = acquireLayoutLock(fixture.stateDir, {
                    mode: "exclusive",
                    busyTimeoutMs: 0,
                    createIfMissing: false,
                  });
                  lease.release();
                  yield* fs
                    .writeFileString(
                      `${fixture.stateDir}/environment-restore-journal.json`,
                      '{"version":1}\n',
                    )
                    .pipe(Effect.orDie);
                  yield* Deferred.succeed(fencePlanted, undefined);
                }),
              ),
            ),
            Effect.flip,
            Effect.forkChild,
          );
          yield* Deferred.await(fencePlanted);
          yield* TestClock.adjust(Duration.seconds(5));
          const fenceErr = yield* Fiber.join(fiberB);
          assert.equal(fenceErr._tag, "SecretStoreAdmissionError");
          assert.equal(bTicks, 1);

          // Part C: installer barrier holds no layout borrower, and fencing during install refuses the later commit phase.
          const installFixture = yield* acquireIsolatedHomeFixture(
            "t3-connect-installer-barrier-",
            {
              createStateDir: true,
            },
          );
          const installConfig = yield* makeIsolatedServerConfig(installFixture);
          const initLock = acquireLayoutLock(installFixture.stateDir, {
            mode: "shared",
            busyTimeoutMs: 0,
            createIfMissing: true,
          });
          initLock.release();
          let exclusiveAtInstaller = false;
          const installerLayer = Layer.mergeAll(
            makeCloudCliStorageLayer(installConfig).pipe(
              Layer.provideMerge(ServerConfig.layer(installConfig)),
            ),
            Layer.succeed(RelayClient.RelayClient, {
              resolve: Effect.succeed({
                status: "missing" as const,
                version: RelayClient.CLOUDFLARED_VERSION,
              }),
              install: Effect.die("unused"),
              installWithProgress: () =>
                Effect.gen(function* () {
                  const probe = acquireLayoutLock(installFixture.stateDir, {
                    mode: "exclusive",
                    busyTimeoutMs: 0,
                    createIfMissing: false,
                  });
                  probe.release();
                  exclusiveAtInstaller = true;
                  // Fence the home while the installer ran; the later commit phase must refuse.
                  yield* fs
                    .writeFileString(
                      `${installFixture.stateDir}/environment-restore-journal.json`,
                      '{"version":1}\n',
                    )
                    .pipe(Effect.orDie);
                  return managedExecutable;
                }),
              pruneManagedVersions: Effect.void,
            }),
            Layer.succeed(
              (yield* Effect.promise(() => import("../cloud/CliTokenManager.ts")))
                .CloudCliTokenManager,
              {
                get: Effect.succeed({
                  _tag: "Authorized" as const,
                  token: {
                    accessToken: "a",
                    refreshToken: "r",
                    expiresAtEpochMs: 9_999_999_999_999,
                    identity: "test@example.com",
                  },
                }),
                getExisting: Effect.succeedSome({
                  accessToken: "a",
                  refreshToken: "r",
                  expiresAtEpochMs: 9_999_999_999_999,
                  identity: "test@example.com",
                }),
                hasCredential: Effect.succeed(true),
                store: () => Effect.void,
                clear: Effect.void,
              },
            ),
            installFixture.hostLayer,
            FetchHttpClient.layer,
            Layer.fresh(TestConsole.layer),
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
          );
          const installErr = yield* linkEnvironmentForConnect({
            headless: true,
            installRelayClient: true,
          }).pipe(Effect.provide(installerLayer), Effect.flip);
          assert.isTrue(exclusiveAtInstaller);
          assert.equal(installErr._tag, "SecretStoreAdmissionError");
        }),
    );

    it.effect(
      "waitForReachability propagates local DB/storage and typed remote errors while treating only unavailable transport as absence",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const savedExitCode = process.exitCode;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              process.exitCode = savedExitCode;
            }),
          );

          const makeLiveFixture = (prefix: string) =>
            Effect.gen(function* () {
              const fixture = yield* acquireIsolatedHomeFixture(prefix, { createStateDir: true });
              const config = yield* makeIsolatedServerConfig(fixture);
              const state = yield* makePersistedServerRuntimeState({
                config: { host: "127.0.0.1", devUrl: undefined },
                port: 3_773,
              });
              yield* persistServerRuntimeState({
                path: config.serverRuntimeStatePath,
                state: { ...state, ownerId: "live-server" },
              });
              return { fixture, config };
            });

          const runReachability = (
            fixture: Awaited<Effect.Success<ReturnType<typeof makeLiveFixture>>>["fixture"],
            config: ServerConfig.ServerConfig["Service"],
            fetchImpl: typeof globalThis.fetch,
          ) =>
            Effect.gen(function* () {
              const storageLayer = makeCloudCliStorageLayer(config).pipe(
                Layer.provideMerge(ServerConfig.layer(config)),
              );
              const fiber = yield* waitForReachability().pipe(
                Effect.provide(
                  Layer.mergeAll(
                    storageLayer,
                    fixture.hostLayer,
                    Layer.fresh(TestConsole.layer),
                    FetchHttpClient.layer,
                  ),
                ),
                Effect.provideService(FetchHttpClient.Fetch, fetchImpl),
                Effect.result,
                Effect.forkChild,
              );
              for (let i = 0; i < 15; i++) {
                yield* TestClock.adjust(Duration.seconds(5));
              }
              return yield* Fiber.join(fiber);
            });

          // 1. Pending DB propagates CliDatabaseNotReadyError instead of looking like an absent server.
          const pending = yield* makeLiveFixture("t3-connect-reach-pending-");
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA journal_mode = WAL;`;
            yield* runMigrations({ toMigrationInclusive: 81 });
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: pending.config.dbPath })));
          const pendingResult = yield* runReachability(pending.fixture, pending.config, async () =>
            Promise.reject(new Error("fetch must not run")),
          );
          assert.equal(pendingResult._tag, "Failure");
          if (pendingResult._tag === "Failure") {
            assert.equal(pendingResult.failure._tag, "CliDatabaseNotReadyError");
          }

          // 2. Corrupt DB propagates SqlError instead of looking like an absent server.
          const corrupt = yield* makeLiveFixture("t3-connect-reach-corrupt-");
          yield* fs.writeFileString(corrupt.config.dbPath, "not a sqlite database\n");
          const corruptResult = yield* runReachability(corrupt.fixture, corrupt.config, async () =>
            Promise.reject(new Error("fetch must not run")),
          );
          assert.equal(corruptResult._tag, "Failure");
          if (corruptResult._tag === "Failure") {
            assert.isTrue(SqlError.isSqlError(corruptResult.failure));
          }

          // 3. Typed remote HTTP error (401 Unauthorized) propagates instead of collapsing to null.
          const remoteErr = yield* makeLiveFixture("t3-connect-reach-http-");
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA journal_mode = WAL;`;
            yield* runMigrations();
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: remoteErr.config.dbPath })));
          const remoteErrResult = yield* runReachability(
            remoteErr.fixture,
            remoteErr.config,
            async () => new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 }),
          );
          assert.equal(remoteErrResult._tag, "Failure");

          // 4. Genuine transport error (connection refused) is treated as absence, releases lease, and retries.
          const transport = yield* makeLiveFixture("t3-connect-reach-transport-");
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA journal_mode = WAL;`;
            yield* runMigrations();
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: transport.config.dbPath })));
          let transportAttempts = 0;
          let exclusiveDuringTransportRetry = false;
          const retryReached = yield* Deferred.make<void>();
          const baseClock = yield* Clock.Clock;
          const transportClock: Clock.Clock = {
            ...baseClock,
            sleep: (duration) =>
              Duration.equals(duration, Duration.seconds(5))
                ? Effect.gen(function* () {
                    const probe = acquireLayoutLock(transport.fixture.stateDir, {
                      mode: "exclusive",
                      busyTimeoutMs: 0,
                      createIfMissing: false,
                    });
                    probe.release();
                    exclusiveDuringTransportRetry = true;
                    yield* Deferred.succeed(retryReached, undefined);
                  }).pipe(Effect.andThen(baseClock.sleep(duration)))
                : baseClock.sleep(duration),
          };
          const transportStorageLayer = makeCloudCliStorageLayer(transport.config).pipe(
            Layer.provideMerge(ServerConfig.layer(transport.config)),
          );
          const transportFiber = yield* waitForReachability().pipe(
            Effect.provide(
              Layer.mergeAll(
                transportStorageLayer,
                transport.fixture.hostLayer,
                Layer.fresh(TestConsole.layer),
                FetchHttpClient.layer,
              ),
            ),
            Effect.provideService(Clock.Clock, transportClock),
            Effect.provideService(FetchHttpClient.Fetch, async () => {
              transportAttempts += 1;
              if (transportAttempts === 1) {
                throw Object.assign(new TypeError("fetch failed"), {
                  cause: Object.assign(new Error("connect ECONNREFUSED"), {
                    code: "ECONNREFUSED",
                  }),
                });
              }
              return Response.json({
                status: "reachable",
                checkedAt: "2026-01-01T00:00:05.000Z",
                readyConnections: 2,
                protocol: "quic",
              });
            }),
            Effect.result,
            Effect.forkChild,
          );
          yield* Deferred.await(retryReached);
          assert.isTrue(exclusiveDuringTransportRetry);
          yield* TestClock.adjust(Duration.seconds(5));
          const transportResult = yield* Fiber.join(transportFiber);
          assert.equal(transportResult._tag, "Success");
          assert.equal(transportAttempts, 2);
        }),
    );
  },
);
