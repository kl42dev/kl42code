// @effect-diagnostics nodeBuiltinImport:off - CLI integration exercises disposable filesystem and lock boundaries.
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { connectDeviceVerificationCode, ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestConsole from "effect/testing/TestConsole";
import { Command, GlobalFlag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { vi } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { acquireLayoutLock, SecretStoreLockError } from "../auth/SecretStoreLock.ts";
import {
  acquireIsolatedHomeFixture,
  makeIsolatedServerConfig,
} from "../auth/secretStoreIsolation.testkit.ts";
import { cli } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import * as McpBridge from "../mcp/AcpMcpStdioBridge.ts";
import { migrationManifest, runMigrations } from "../persistence/Migrations.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { runConnectDeviceApprove, runConnectDeviceRevoke } from "./auth.ts";

const layerCliRuntime = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  TestConsole.layer,
);

const fakeProcessRunnerLayer = Layer.mock(ProcessRunner.ProcessRunner)({
  run: () =>
    Effect.succeed({
      stdout: "",
      stderr: "",
      code: 1 as never,
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    }),
});

const runCli = (args: ReadonlyArray<string>) => Command.runWith(cli, { version: "0.0.0" })(args);

const testDeviceMeta = { deviceType: "desktop" as const, label: "Test Device" };

const dropFetch: typeof globalThis.fetch = () =>
  Promise.reject(
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
    }),
  );

const unreachableFetch: typeof globalThis.fetch = () =>
  Promise.reject(
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    }),
  );

const withAuth = Effect.fn(function* <A, E>(
  fixture: { readonly fixtureRoot: string; readonly baseDir: string },
  use: (auth: EnvironmentAuth.EnvironmentAuth["Service"]) => Effect.Effect<A, E>,
) {
  const config = yield* makeIsolatedServerConfig(fixture);
  return yield* EnvironmentAuth.EnvironmentAuth.pipe(
    Effect.flatMap(use),
    Effect.provide(EnvironmentAuth.layerRuntime.pipe(Layer.provide(ServerConfig.layer(config)))),
  );
});

const writeLiveRuntimeRecord = Effect.fn(function* (
  stateDir: string,
  options?: { readonly ownerId?: string },
) {
  const state = yield* makePersistedServerRuntimeState({
    config: { host: "127.0.0.1", devUrl: undefined },
    port: 3_773,
  });
  yield* persistServerRuntimeState({
    path: NodePath.join(stateDir, "server-runtime.json"),
    state: options?.ownerId === undefined ? state : { ...state, ownerId: options.ownerId },
  });
});

it.layer(layerCliRuntime)("cli auth, pair, and thread admission", (it) => {
  it.effect(
    "live pairing/session revokes share one admitted scope through session revoke and fail without fallback on unanswered send",
    () =>
      Effect.gen(function* () {
        const fixture = yield* acquireIsolatedHomeFixture("t3-cli-auth-live-", {
          createStateDir: true,
        });
        const issuedPairing = yield* withAuth(fixture, (auth) =>
          auth.createPairingLink({ subject: "one-time-token", label: "live-revoke" }),
        );
        const issuedSession = yield* withAuth(fixture, (auth) =>
          auth.issueSession({ label: "live-session" }),
        );
        yield* writeLiveRuntimeRecord(fixture.stateDir, { ownerId: "live-server" });

        // 1. Live revoke holds shared layout during HTTP request (exclusive probe contends)
        //    and releases cleanly after revoking its temporary CLI session.
        const seenBodies: Array<unknown> = [];
        let exclusiveBlockedDuringRequest = false;
        const liveFetch: typeof globalThis.fetch = async (_input, init) => {
          try {
            const probe = acquireLayoutLock(fixture.stateDir, {
              mode: "exclusive",
              busyTimeoutMs: 0,
              createIfMissing: false,
            });
            probe.release();
          } catch (error) {
            if (error instanceof SecretStoreLockError && error.reason === "busy") {
              exclusiveBlockedDuringRequest = true;
            }
          }
          seenBodies.push(init?.body ? JSON.parse(String(init.body)) : null);
          return Response.json({ revoked: true });
        };

        yield* runCli([
          "auth",
          "pairing",
          "revoke",
          issuedPairing.id,
          "--base-dir",
          fixture.baseDir,
        ]).pipe(
          Effect.provide(Layer.mergeAll(fixture.hostLayer, fakeProcessRunnerLayer)),
          Effect.provideService(FetchHttpClient.Fetch, liveFetch),
        );
        assert.isTrue(exclusiveBlockedDuringRequest);
        assert.deepEqual(seenBodies, [{ id: issuedPairing.id }]);
        // Exclusive probe succeeds immediately after CLI exits.
        const postLive = acquireLayoutLock(fixture.stateDir, {
          mode: "exclusive",
          busyTimeoutMs: 0,
          createIfMissing: false,
        });
        postLive.release();
        // Temporary CLI session was revoked inside the live scope.
        const remainingSessions = yield* withAuth(fixture, (auth) => auth.listSessions());
        assert.deepEqual(
          remainingSessions.map((session) => session.sessionId),
          [issuedSession.sessionId],
        );

        // 2. Uncertain connected send (socket drop after connect) fails with RunningServerNoReplyError
        //    and NEVER falls back to local revocation.
        const noReplyErr = yield* runCli([
          "auth",
          "session",
          "revoke",
          issuedSession.sessionId,
          "--base-dir",
          fixture.baseDir,
        ]).pipe(
          Effect.provide(Layer.mergeAll(fixture.hostLayer, fakeProcessRunnerLayer)),
          Effect.provideService(FetchHttpClient.Fetch, dropFetch),
          Effect.flip,
        );
        assert.isTrue(Predicate.isTagged(noReplyErr, "RunningServerNoReplyError"));
        // Target session is still active because local fallback did NOT run.
        const sessionsAfterDrop = yield* withAuth(fixture, (auth) => auth.listSessions());
        assert.isTrue(
          sessionsAfterDrop.some((session) => session.sessionId === issuedSession.sessionId),
        );
      }),
  );

  it.effect(
    "stopped fallback releases live scope before local ownership and succeeds with pending migration",
    () =>
      Effect.gen(function* () {
        const fixture = yield* acquireIsolatedHomeFixture("t3-cli-auth-fallback-", {
          createStateDir: true,
        });
        const config = yield* makeIsolatedServerConfig(fixture);
        const pendingId = migrationManifest.at(-2)![0];
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL;`;
          yield* runMigrations({ toMigrationInclusive: pendingId });
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: config.dbPath })));
        yield* writeLiveRuntimeRecord(fixture.stateDir, { ownerId: "stopped-server" });

        yield* runCli([
          "auth",
          "pairing",
          "revoke",
          "nonexistent-pairing-id",
          "--base-dir",
          fixture.baseDir,
        ]).pipe(
          Effect.provide(Layer.mergeAll(fixture.hostLayer, fakeProcessRunnerLayer)),
          Effect.provideService(FetchHttpClient.Fetch, unreachableFetch),
        );

        // Migration completed under local owned scope and locks were released.
        const rows = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ readonly id: number }>`
            SELECT MAX(migration_id) AS id FROM effect_sql_migrations
          `;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: config.dbPath })));
        assert.equal(rows[0]?.id, migrationManifest.at(-1)![0]);
        const exclusive = acquireLayoutLock(fixture.stateDir, {
          mode: "exclusive",
          busyTimeoutMs: 0,
          createIfMissing: false,
        });
        exclusive.release();
      }),
  );

  it.effect(
    "connect-device approve and revoke close pre-lookup before changeState and re-read changed or ambiguous codes",
    () =>
      Effect.gen(function* () {
        // Two distinct thumbprints sharing first 8 chars -> identical verification code!
        const deviceA = "AAAAAAAA11111111111111111111111111111111111";
        const deviceB = "AAAAAAAA22222222222222222222222222222222222";
        const sharedCode = connectDeviceVerificationCode(deviceA);
        assert.equal(connectDeviceVerificationCode(deviceB), sharedCode);

        // Approve: target ID changes between pre-lookup and live branch.
        const approveFixture = yield* acquireIsolatedHomeFixture("t3-cli-auth-approve-", {
          createStateDir: true,
        });
        yield* withAuth(approveFixture, (auth) =>
          Effect.gen(function* () {
            const credA = yield* auth.issueConnectCredential({
              proofKeyThumbprint: deviceA,
              requireApproval: true,
            });
            yield* auth
              .exchangeBootstrapCredentialForAccessToken(
                credA.credential,
                undefined,
                testDeviceMeta,
                { proofKeyThumbprint: deviceA },
              )
              .pipe(Effect.ignore);
          }),
        );
        const [initialReqId] = yield* withAuth(approveFixture, (auth) =>
          auth.connectRequestsShowingCode(sharedCode),
        );
        assert.isDefined(initialReqId);
        yield* writeLiveRuntimeRecord(approveFixture.stateDir, { ownerId: "live-server" });

        let preLookupReleased = false;
        let replacementReqId: string | undefined;
        const approvedPayloads: Array<{ readonly pairingLinkId: string }> = [];
        const approveFetch: typeof globalThis.fetch = async (_input, init) => {
          approvedPayloads.push(JSON.parse(String(init?.body)));
          return Response.json({ approved: true });
        };

        yield* runConnectDeviceApprove(
          { baseDir: Option.some(approveFixture.baseDir), devUrl: Option.none(), code: sharedCode },
          {
            onAfterPreLookup: Effect.gen(function* () {
              // Prove outer pre-lookup scope is completely closed before changeState.
              const probe = acquireLayoutLock(approveFixture.stateDir, {
                mode: "exclusive",
                busyTimeoutMs: 0,
                createIfMissing: false,
              });
              probe.release();
              preLookupReleased = true;
              // Replace deviceA's request with deviceB's request (same code, new pairingLinkId).
              yield* withAuth(approveFixture, (auth) =>
                Effect.gen(function* () {
                  yield* auth.revokePairingLink(initialReqId!);
                  const credB = yield* auth.issueConnectCredential({
                    proofKeyThumbprint: deviceB,
                    requireApproval: true,
                  });
                  yield* auth
                    .exchangeBootstrapCredentialForAccessToken(
                      credB.credential,
                      undefined,
                      testDeviceMeta,
                      { proofKeyThumbprint: deviceB },
                    )
                    .pipe(Effect.ignore);
                  const [nextId] = yield* auth.connectRequestsShowingCode(sharedCode);
                  replacementReqId = nextId;
                }),
              );
            }),
          },
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              approveFixture.hostLayer,
              fakeProcessRunnerLayer,
              Layer.succeed(GlobalFlag.LogLevel, Option.none()),
            ),
          ),
          Effect.provideService(FetchHttpClient.Fetch, approveFetch),
        );
        assert.isTrue(preLookupReleased);
        assert.isDefined(replacementReqId);
        assert.notEqual(replacementReqId, initialReqId);
        // Live branch re-read by code and sent the NEW pairingLinkId, not the stale one!
        assert.deepEqual(approvedPayloads, [{ pairingLinkId: replacementReqId }]);

        // Approve: becomes ambiguous before local branch and approves neither.
        const ambigApproveFixture = yield* acquireIsolatedHomeFixture(
          "t3-cli-auth-ambig-approve-",
          {
            createStateDir: true,
          },
        );
        yield* withAuth(ambigApproveFixture, (auth) =>
          Effect.gen(function* () {
            const credA = yield* auth.issueConnectCredential({
              proofKeyThumbprint: deviceA,
              requireApproval: true,
            });
            yield* auth
              .exchangeBootstrapCredentialForAccessToken(
                credA.credential,
                undefined,
                testDeviceMeta,
                { proofKeyThumbprint: deviceA },
              )
              .pipe(Effect.ignore);
          }),
        );
        yield* runConnectDeviceApprove(
          {
            baseDir: Option.some(ambigApproveFixture.baseDir),
            devUrl: Option.none(),
            code: sharedCode,
          },
          {
            onAfterPreLookup: withAuth(ambigApproveFixture, (auth) =>
              Effect.gen(function* () {
                const credB = yield* auth.issueConnectCredential({
                  proofKeyThumbprint: deviceB,
                  requireApproval: true,
                });
                yield* auth
                  .exchangeBootstrapCredentialForAccessToken(
                    credB.credential,
                    undefined,
                    testDeviceMeta,
                    { proofKeyThumbprint: deviceB },
                  )
                  .pipe(Effect.ignore);
              }),
            ),
          },
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              ambigApproveFixture.hostLayer,
              fakeProcessRunnerLayer,
              Layer.succeed(GlobalFlag.LogLevel, Option.none()),
            ),
          ),
        );
        const stillWaiting = yield* withAuth(ambigApproveFixture, (auth) =>
          auth.connectRequestsShowingCode(sharedCode),
        );
        assert.equal(stillWaiting.length, 2);

        // Revoke: target changes to deviceB, and ambiguous prints ambiguity.
        const revokeFixture = yield* acquireIsolatedHomeFixture("t3-cli-auth-revoke-", {
          createStateDir: true,
        });
        const deviceMeta = { deviceType: "desktop" as const, label: "Test Device" };
        const trustDevice = (thumbprint: string) =>
          withAuth(revokeFixture, (auth) =>
            Effect.gen(function* () {
              const cred = yield* auth.issueConnectCredential({
                proofKeyThumbprint: thumbprint,
                requireApproval: false,
              });
              yield* auth.exchangeBootstrapCredentialForAccessToken(
                cred.credential,
                undefined,
                deviceMeta,
                { proofKeyThumbprint: thumbprint },
              );
            }),
          );
        yield* trustDevice(deviceA);
        yield* runConnectDeviceRevoke(
          { baseDir: Option.some(revokeFixture.baseDir), devUrl: Option.none(), code: sharedCode },
          {
            onAfterPreLookup: Effect.gen(function* () {
              const probe = acquireLayoutLock(revokeFixture.stateDir, {
                mode: "exclusive",
                busyTimeoutMs: 0,
                createIfMissing: false,
              });
              probe.release();
              // Replace trusted deviceA with trusted deviceB.
              yield* withAuth(revokeFixture, (auth) => auth.revokeConnectDevice(deviceA));
              yield* trustDevice(deviceB);
            }),
          },
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              revokeFixture.hostLayer,
              fakeProcessRunnerLayer,
              Layer.succeed(GlobalFlag.LogLevel, Option.none()),
            ),
          ),
        );
        const devicesAfterRevoke = yield* withAuth(revokeFixture, (auth) =>
          auth.listConnectDevices(),
        );
        assert.deepEqual(devicesAfterRevoke, []);

        // Ambiguous revoke leaves both trusted devices intact and prints ambiguity line.
        yield* trustDevice(deviceA);
        yield* runConnectDeviceRevoke(
          { baseDir: Option.some(revokeFixture.baseDir), devUrl: Option.none(), code: sharedCode },
          { onAfterPreLookup: trustDevice(deviceB) },
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              revokeFixture.hostLayer,
              fakeProcessRunnerLayer,
              Layer.succeed(GlobalFlag.LogLevel, Option.none()),
            ),
          ),
        );
        const devicesAfterAmbig = yield* withAuth(revokeFixture, (auth) =>
          auth.listConnectDevices(),
        );
        assert.equal(devicesAfterAmbig.length, 2);
        const logLines = (yield* TestConsole.logLines).map(String);
        assert.isTrue(
          logLines.some((line) =>
            line.includes(
              `More than one trusted device shows ${sharedCode}; revoke it from a client.`,
            ),
          ),
        );
      }),
  );

  it.effect(
    "live auth, pair, and thread entry points work through admitted runtime with preserved stdout/JSON and refuse fenced homes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* acquireIsolatedHomeFixture("t3-cli-entry-points-", {
          createStateDir: true,
        });
        const runtimeEnvLayer = Layer.mergeAll(
          fixture.hostLayer,
          fakeProcessRunnerLayer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
        );

        // 1. `auth pairing create --json` & `auth session issue --json` preserve exact JSON shapes.
        yield* runCli(["auth", "pairing", "create", "--json", "--base-dir", fixture.baseDir]).pipe(
          Effect.provide(runtimeEnvLayer),
        );
        const pairingLine = String((yield* TestConsole.logLines).at(-1) ?? "");
        const pairingJson = JSON.parse(pairingLine) as Record<string, unknown>;
        assert.isString(pairingJson.id);
        assert.isString(pairingJson.credential);
        assert.isString(pairingJson.expiresAt);

        yield* runCli(["auth", "session", "issue", "--json", "--base-dir", fixture.baseDir]).pipe(
          Effect.provide(runtimeEnvLayer),
        );
        const sessionLine = String((yield* TestConsole.logLines).at(-1) ?? "");
        const sessionJson = JSON.parse(sessionLine) as Record<string, unknown>;
        assert.isString(sessionJson.sessionId);
        assert.isString(sessionJson.token);
        assert.isString(sessionJson.expiresAt);

        // 2. `pair --base-dir` against live server mints pairing token through admitted EnvironmentAuth.layerRuntime.
        yield* writeLiveRuntimeRecord(fixture.stateDir, { ownerId: "live-server" });
        const envFetch: typeof globalThis.fetch = async () =>
          Response.json({
            environmentId: "env-pair-test",
            label: "Pair Host",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0-test",
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            capabilities: { repositoryIdentity: true },
          });
        yield* runCli(["pair", "--base-dir", fixture.baseDir]).pipe(
          Effect.provide(runtimeEnvLayer),
          Effect.provideService(FetchHttpClient.Fetch, envFetch),
        );
        const pairOut = String((yield* TestConsole.logLines).at(-1) ?? "");
        assert.include(pairOut, "/pair#token=");

        // 3. `thread list --project proj-1 --json --base-dir` issues MCP session through real admitted EnvironmentAuth.layerRuntime.
        using _mcpSpy = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
          Effect.succeed({
            call: (tool) =>
              Effect.succeed({
                structuredContent:
                  tool === "t3_project_list"
                    ? {
                        projects: [
                          { id: "proj-1", title: "Demo", workspaceRoot: fixture.fixtureRoot },
                        ],
                        nextCursor: null,
                      }
                    : {
                        projectId: "proj-1",
                        currentThreadId: null,
                        threads: [],
                        nextCursor: null,
                        total: 0,
                      },
              }),
          }),
        );
        yield* runCli([
          "thread",
          "list",
          "--project",
          "proj-1",
          "--json",
          "--base-dir",
          fixture.baseDir,
        ]).pipe(Effect.provide(runtimeEnvLayer));
        const threadLine = String((yield* TestConsole.logLines).at(-1) ?? "");
        assert.deepEqual(JSON.parse(threadLine), []);

        // 4. Fenced home refuses auth, pair, and thread before mutating state.
        yield* fs.writeFileString(
          NodePath.join(fixture.stateDir, "environment-restore-journal.json"),
          '{"version":1}\n',
        );
        for (const args of [
          ["auth", "pairing", "list", "--base-dir", fixture.baseDir],
          ["pair", "--base-dir", fixture.baseDir],
          ["thread", "list", "--base-dir", fixture.baseDir],
        ] as const) {
          const err = yield* runCli(args).pipe(
            Effect.provide(runtimeEnvLayer),
            Effect.provideService(FetchHttpClient.Fetch, envFetch),
            Effect.flip,
          );
          assert.isTrue(Predicate.isTagged(err, "SecretStoreAdmissionError"));
        }
      }),
  );
});
