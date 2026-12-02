// @effect-diagnostics nodeBuiltinImport:off - A separate Node process proves filesystem exclusion.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as ProperLockfile from "proper-lockfile";
import { vi } from "vite-plus/test";

import {
  acquireIsolatedHomeFixture,
  makeIsolatedServerConfig,
} from "../auth/secretStoreIsolation.testkit.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import { makeCodexChatGptAuth } from "./CodexChatGptAuth.ts";
import { withChatGptSessionLock } from "./CodexChatGptSessionLock.ts";
import * as ProviderCredentialStore from "./ProviderCredentialStore.ts";

vi.mock("proper-lockfile", { spy: true });

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const lockModule = NodeModule.createRequire(import.meta.url).resolve("proper-lockfile");
const instanceId = ProviderInstanceId.make("cross-process-test");
const lockTargetFor = (locksDir: string, key: string) =>
  NodePath.join(locksDir, `codex-chatgpt-${key}`);

const probe = (locksDir: string, key = "session") =>
  Effect.promise(async () => {
    const { stdout } = await execFile(process.execPath, [
      "-e",
      `
    const { lock } = require(process.argv[1]);
    lock(process.argv[2], { realpath: false }).then(async release => {
      await release(); process.stdout.write('acquired');
    }, error => {
      if (error.code === 'ELOCKED') process.stdout.write('blocked');
      else { console.error(error); process.exitCode = 1; }
    });
  `,
      lockModule,
      lockTargetFor(locksDir, key),
    ]);
    return stdout;
  });

it.live(
  "excludes another process at stateDir/locks/codex-chatgpt-<key> and releases after update",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const fixture = yield* acquireIsolatedHomeFixture("codex-lock-live-", {
          createStateDir: true,
        });
        const locksDir = NodePath.join(fixture.stateDir, "locks");
        const secretsDir = NodePath.join(fixture.stateDir, "secrets");
        NodeFS.mkdirSync(locksDir, { recursive: true, mode: 0o755 });
        NodeFS.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });

        const blocked = yield* withChatGptSessionLock(
          locksDir,
          "session",
          instanceId,
          Effect.gen(function* () {
            if (platform !== "win32") {
              assert.strictEqual(NodeFS.lstatSync(locksDir).mode & 0o777, 0o700);
            }
            assert.deepEqual(NodeFS.readdirSync(secretsDir), []);
            return yield* probe(locksDir, "session");
          }),
        );
        assert.strictEqual(blocked, "blocked");
        assert.strictEqual(yield* probe(locksDir, "session"), "acquired");
        assert.deepEqual(NodeFS.readdirSync(secretsDir), []);

        // Also creates a missing locks directory with mode 0o700 automatically.
        const freshLocksDir = NodePath.join(fixture.stateDir, "locks-fresh");
        yield* withChatGptSessionLock(freshLocksDir, "session", instanceId, Effect.void);
        if (platform !== "win32") {
          assert.strictEqual(NodeFS.lstatSync(freshLocksDir).mode & 0o777, 0o700);
        }

        // Refuses to adopt a look-alike locks directory on case/Unicode-folding filesystems (R-L2-K).
        const lookalikeFixture = yield* acquireIsolatedHomeFixture("codex-lock-lookalike-", {
          createStateDir: true,
        });
        const lookalikeLocksDir = NodePath.join(lookalikeFixture.stateDir, "loc\u212as");
        const expectedLocksDir = NodePath.join(lookalikeFixture.stateDir, "locks");
        NodeFS.mkdirSync(lookalikeLocksDir, { recursive: true, mode: 0o700 });
        if (NodeFS.existsSync(expectedLocksDir)) {
          const error = yield* withChatGptSessionLock(
            expectedLocksDir,
            "session",
            instanceId,
            Effect.void,
          ).pipe(Effect.flip);
          assert.include(error.detail, expectedLocksDir);
          assert.deepEqual(NodeFS.readdirSync(lookalikeLocksDir), []);
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("releases the cross-process lease when the operation is interrupted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("codex-lock-interrupt-", {
        createStateDir: true,
      });
      const locksDir = NodePath.join(fixture.stateDir, "locks");
      NodeFS.mkdirSync(locksDir, { recursive: true, mode: 0o700 });
      const entered = yield* Deferred.make<void, Error>();
      const operation = yield* withChatGptSessionLock(
        locksDir,
        "session",
        instanceId,
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined);
          return yield* Effect.never;
        }),
      ).pipe(
        Effect.onError((cause) =>
          Deferred.fail(entered, new Error(String(cause))).pipe(Effect.ignore),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(entered);
      assert.strictEqual(yield* probe(locksDir, "session"), "blocked");
      yield* Fiber.interrupt(operation);
      assert.strictEqual(yield* probe(locksDir, "session"), "acquired");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("refuses a symlink or non-directory at the locks directory", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("codex-lock-unsafe-", {
        createStateDir: true,
      });
      const locksDir = NodePath.join(fixture.stateDir, "locks");
      const externalDir = NodePath.join(fixture.fixtureRoot, "external-target");
      NodeFS.mkdirSync(externalDir, { recursive: true });
      NodeFS.symlinkSync(externalDir, locksDir);

      const symlinkError = yield* withChatGptSessionLock(
        locksDir,
        "session",
        instanceId,
        Effect.void,
      ).pipe(Effect.flip);
      assert.strictEqual(symlinkError.operation, "credential-lock");
      assert.deepEqual(NodeFS.readdirSync(externalDir), []);

      NodeFS.unlinkSync(locksDir);
      NodeFS.writeFileSync(locksDir, "not-a-directory", { mode: 0o600 });
      const fileError = yield* withChatGptSessionLock(
        locksDir,
        "session",
        instanceId,
        Effect.void,
      ).pipe(Effect.flip);
      assert.strictEqual(fileError.operation, "credential-lock");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "interrupting a waiter on a held Codex lease cancels immediately, and retrying acquires after release",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* acquireIsolatedHomeFixture("codex-lock-waiter-", {
          createStateDir: true,
        });
        const locksDir = NodePath.join(fixture.stateDir, "locks");
        NodeFS.mkdirSync(locksDir, { recursive: true, mode: 0o700 });

        const actualProperLockfile = yield* Effect.promise(() =>
          vi.importActual<typeof ProperLockfile>("proper-lockfile"),
        );
        let externalReleased = false;
        const releaseExternal = yield* Effect.acquireRelease(
          Effect.promise(() =>
            actualProperLockfile.lock(lockTargetFor(locksDir, "session"), {
              realpath: false,
              stale: 120_000,
              update: 10_000,
              retries: 0,
            }),
          ),
          (release) =>
            externalReleased ? Effect.void : Effect.promise(() => release().catch(() => undefined)),
        );

        const firstContended = Promise.withResolvers<void>();
        const secondContended = Promise.withResolvers<void>();
        let contendedCount = 0;
        using _lockSpy = vi
          .spyOn(ProperLockfile, "lock")
          .mockImplementation(async (targetPath, options) => {
            assert.strictEqual(targetPath, lockTargetFor(locksDir, "session"));
            assert.strictEqual(options?.retries, 0);
            try {
              return await actualProperLockfile.lock(targetPath, options);
            } catch (error) {
              if (
                error instanceof Error &&
                "code" in error &&
                (error as { code?: unknown }).code === "ELOCKED"
              ) {
                contendedCount += 1;
                if (contendedCount === 1) firstContended.resolve();
                if (contendedCount === 2) secondContended.resolve();
              }
              throw error;
            }
          });

        let waiterEntered = false;
        const waiter = yield* withChatGptSessionLock(
          locksDir,
          "session",
          instanceId,
          Effect.sync(() => {
            waiterEntered = true;
          }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() =>
              firstContended.reject(new Error("waiter finished without hitting ELOCKED")),
            ),
          ),
          Effect.forkChild,
        );

        yield* Effect.promise(() => firstContended.promise);
        assert.isFalse(waiterEntered);

        // Stop/cancellation interrupts the waiting fiber immediately without waiting for release.
        yield* Fiber.interrupt(waiter);
        const waiterExit = yield* Fiber.await(waiter);
        assert.isTrue(Exit.isFailure(waiterExit));
        assert.isFalse(waiterEntered);

        // A second waiter retries on TestClock and succeeds only after the holder releases.
        let secondEntered = false;
        const secondWaiter = yield* withChatGptSessionLock(
          locksDir,
          "session",
          instanceId,
          Effect.sync(() => {
            secondEntered = true;
            return "acquired-after-release";
          }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() =>
              secondContended.reject(new Error("secondWaiter finished without hitting ELOCKED")),
            ),
          ),
          Effect.forkChild,
        );
        yield* Effect.promise(() => secondContended.promise);
        assert.isFalse(secondEntered);
        externalReleased = true;
        yield* Effect.promise(() => releaseExternal());
        yield* TestClock.adjust("500 millis");
        const result = yield* Fiber.join(secondWaiter);
        assert.strictEqual(result, "acquired-after-release");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "makeCodexChatGptAuth uses stateDir/locks/codex-chatgpt-<binding.key> and never writes locks under secrets/",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const fixture = yield* acquireIsolatedHomeFixture("codex-auth-lock-", {
          createStateDir: true,
        });
        const serverConfig = yield* makeIsolatedServerConfig(fixture);
        NodeFS.mkdirSync(serverConfig.secretsDir, { recursive: true, mode: 0o700 });
        const locksDir = NodePath.join(fixture.stateDir, "locks");

        let observedLockHeld = false;
        let observedSecretsEntries: ReadonlyArray<string> = [];
        let expectedLockPath = "";

        const diskStore = ServerSecretStore.ServerSecretStore.of({
          directory: serverConfig.secretsDir,
          get: () => Effect.succeedNone,
          set: () => Effect.void,
          create: () => Effect.void,
          getOrCreateRandom: () => Effect.die("unused"),
          remove: () =>
            Effect.sync(() => {
              observedLockHeld = NodeFS.existsSync(expectedLockPath);
              observedSecretsEntries = NodeFS.readdirSync(serverConfig.secretsDir);
            }),
        });

        const baseAuthLayer = Layer.mergeAll(
          NodeServices.layer,
          NodePlatformCrypto.layer,
          Layer.succeed(ServerSecretStore.ServerSecretStore, diskStore),
          Layer.succeed(
            ServerEnvironment.ServerEnvironmentIdentity,
            ServerEnvironment.ServerEnvironmentIdentity.of({
              getEnvironmentId: Effect.succeed(
                EnvironmentId.make("00000000-0000-4000-8000-000000000001"),
              ),
            }),
          ),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}"))),
            ),
          ),
          Layer.succeed(
            AnalyticsService.AnalyticsService,
            AnalyticsService.AnalyticsService.of({
              record: () => Effect.void,
              flush: Effect.void,
              recordOwners: () => Effect.void,
            }),
          ),
        );

        const binding = yield* ProviderCredentialStore.make("codex-chatgpt", instanceId).pipe(
          Effect.provide(baseAuthLayer),
        );
        expectedLockPath = `${lockTargetFor(locksDir, binding.binding.key)}.lock`;

        // With ServerConfig present, revoke acquires stateDir/locks/codex-chatgpt-<binding.key>.lock.
        const auth = yield* makeCodexChatGptAuth({ instanceId }).pipe(
          Effect.provide(
            Layer.merge(baseAuthLayer, Layer.succeed(ServerConfig.ServerConfig, serverConfig)),
          ),
        );
        yield* auth.revoke;
        assert.isTrue(observedLockHeld);
        assert.deepEqual(observedSecretsEntries, []);
        assert.isFalse(NodeFS.existsSync(expectedLockPath));
        if (platform !== "win32") {
          assert.strictEqual(NodeFS.lstatSync(locksDir).mode & 0o777, 0o700);
        }

        // Without ServerConfig, a disk-backed store refuses to fall back to secrets/.
        const authWithoutConfig = yield* makeCodexChatGptAuth({ instanceId }).pipe(
          Effect.provide(baseAuthLayer),
        );
        const refused = yield* authWithoutConfig.revoke.pipe(Effect.flip);
        assert.strictEqual(refused.operation, "credential-lock");
        assert.deepEqual(NodeFS.readdirSync(serverConfig.secretsDir), []);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
