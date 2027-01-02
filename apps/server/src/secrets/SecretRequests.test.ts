// @effect-diagnostics nodeBuiltinImport:off - Tests inspect filesystem metadata, symlinks, FIFOs, and open/sync order.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  OrchestratorMcpRequestSecretInput,
  ProjectId,
  type OrchestrationV2ServerCommand,
  SecretProviderId,
  SecretProviderKind,
  SecretRef,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { defineSecretProvider } from "@t3tools/secret-provider-core/shared/definition";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Metric from "effect/Metric";
import * as Tracer from "effect/Tracer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  acquireIsolatedHomeFixture,
  makeIsolatedServerConfig,
} from "../auth/secretStoreIsolation.testkit.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { acquireLayoutLock } from "../auth/SecretStoreLock.ts";
import { runFixtureTransition } from "../auth/secretStoreConversion.testkit.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "./SecretRequests.ts";

vi.mock("node:fs/promises", { spy: true });

const threadId = ThreadId.make("thread-orchestrator");
const turnItemId = TurnItemId.make("turn-item:secret-request:1");
const projectId = ProjectId.make("project-1");
const decodeSecretInput = Schema.decodeUnknownEffect(OrchestratorMcpRequestSecretInput);
const decodeSecretInputExit = Schema.decodeUnknownExit(OrchestratorMcpRequestSecretInput);

const FAKE_KIND = SecretProviderKind.make("fake");
const vault = SecretProviderId.make("vault");
/** Reads `fake://` references from `values` while unlocked, as a password manager would. */
const fakeVault = () => {
  const state = { unlocked: true, values: new Map([["fake://github/token", "ghp_from_vault"]]) };
  const driver = defineSecretProviderDriver({
    kind: FAKE_KIND,
    definition: defineSecretProvider({
      kind: FAKE_KIND,
      label: "Fake",
      configSchema: Schema.Struct({}),
      isReference: (reference) => reference.startsWith("fake://"),
      referencePlaceholder: "fake://item",
      invalidReferenceMessage: "Use fake://item.",
    }),
    read: (_config, references) =>
      Effect.sync(() =>
        references.map((reference) => (state.unlocked ? state.values.get(reference) : undefined)),
      ),
  });
  return {
    state,
    layer: SecretResolver.layer({
      drivers: [driver],
      secretProviders: Effect.succeed({ [vault]: { kind: FAKE_KIND, label: "Vault", config: {} } }),
    }).pipe(Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  };
};

const withService = <A, E>(
  body: (input: {
    readonly service: SecretRequests.SecretRequests["Service"];
    readonly stored: Map<string, Uint8Array>;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
    readonly setSecretStatus: (status: string) => void;
  }) => Effect.Effect<A, E>,
  options: {
    readonly threadId?: ThreadId;
    readonly delivery?: "file";
    readonly fields?: ReadonlyArray<{ readonly name: string; readonly label: string }>;
    readonly directory?: string;
    readonly serverConfig?: ServerConfig.ServerConfig["Service"];
    readonly diskStore?: ServerSecretStore.ServerSecretStore["Service"];
    readonly runStatus?: string;
    readonly initialSecretStatus?: string;
    readonly removeFails?: boolean;
    readonly closedFirst?: boolean;
    readonly failedRecords?: number;
    readonly failAfterCommit?: boolean;
    readonly onDispatch?: (command: OrchestrationV2ServerCommand) => Effect.Effect<void>;
    readonly beforeRemove?: (name: string) => Effect.Effect<void>;
    readonly resolver?: Layer.Layer<SecretResolver.SecretResolver>;
    readonly afterCreate?: Effect.Effect<void>;
  } = {},
) =>
  Effect.gen(function* () {
    const stored = new Map<string, Uint8Array>();
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    let secretStatus = options.initialSecretStatus ?? "pending";
    let failedRecords = options.failedRecords ?? 0;
    let failAfterCommit = options.failAfterCommit ?? false;
    const requestThreadId = options.threadId ?? threadId;
    const baseDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      NodeServices.layer,
      options.resolver ?? fakeVault().layer,
      Layer.succeed(
        ServerSecretStore.ServerSecretStore,
        options.diskStore ??
          ServerSecretStore.ServerSecretStore.of({
            ...(options.directory === undefined ? {} : { directory: options.directory }),
            get: (name) =>
              Effect.yieldNow.pipe(
                Effect.map(() =>
                  Option.map(Option.fromNullishOr(stored.get(name)), (value) =>
                    Uint8Array.from(value),
                  ),
                ),
              ),
            set: (name, value) => Effect.sync(() => void stored.set(name, value)),
            create: (name, value) =>
              stored.has(name)
                ? Effect.fail(
                    new ServerSecretStore.SecretStorePersistError({
                      resource: name,
                      cause: new PlatformError.PlatformError(
                        new PlatformError.SystemError({
                          _tag: "AlreadyExists",
                          module: "FileSystem",
                          method: "open",
                        }),
                      ),
                    } as never),
                  )
                : Effect.sync(() => void stored.set(name, value)).pipe(
                    Effect.andThen(options.afterCreate ?? Effect.void),
                  ),
            getOrCreateRandom: (name, bytes) =>
              Effect.sync(() => {
                const existing = stored.get(name);
                if (existing) return existing;
                const value = new Uint8Array(bytes).fill(7);
                stored.set(name, value);
                return value;
              }),
            remove: (name) =>
              (options.beforeRemove ? options.beforeRemove(name) : Effect.void).pipe(
                Effect.andThen(
                  options.removeFails
                    ? Effect.fail(
                        new ServerSecretStore.SecretStorePersistError({
                          resource: name,
                          cause: new Error("read-only"),
                        }),
                      )
                    : Effect.sync(() => void stored.delete(name)),
                ),
              ),
          }),
      ),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        // Reads yield like a real store, so two answers can both see a pending card.
        getThreadRecords: () =>
          Effect.yieldNow.pipe(
            Effect.as({
              thread: { projectId },
              runs: [{ id: "run-1", status: options.runStatus ?? "running" }],
              turnItems: [
                {
                  id: turnItemId,
                  threadId: requestThreadId,
                  runId: "run-1",
                  nodeId: "node-root",
                  type: "secret_request",
                  label: "GitHub token",
                  reason: "Used as GH_TOKEN.",
                  url: "https://github.com/settings/tokens",
                  ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
                  ...(options.fields === undefined ? {} : { fields: options.fields }),
                  secretStatus,
                },
              ],
            } as never),
          ),
        dispatch: (command) => {
          if (command.type === "secret_request.record" && failedRecords > 0) {
            failedRecords -= 1;
            return Effect.fail(new Error("orchestrator unavailable") as never);
          }
          return Effect.gen(function* () {
            dispatched.push(command);
            if (options.closedFirst && command.type === "secret_request.record") {
              secretStatus = "cancelled";
            } else if (command.type === "secret_request.record" && secretStatus === "pending") {
              secretStatus = command.secretStatus;
            }
            if (options.onDispatch !== undefined) {
              yield* options.onDispatch(command);
            }
            if (failAfterCommit && command.type === "secret_request.record") {
              failAfterCommit = false;
              return yield* Effect.fail(new Error("result delivery lost") as never);
            }
            return {} as never;
          });
        },
      }),
    );
    const layerDependencies =
      options.serverConfig === undefined
        ? baseDependencies
        : Layer.merge(
            baseDependencies,
            Layer.succeed(ServerConfig.ServerConfig, options.serverConfig),
          );
    return yield* Effect.gen(function* () {
      const service = yield* SecretRequests.SecretRequests;
      return yield* body({
        service,
        stored,
        dispatched,
        setSecretStatus: (status) => {
          secretStatus = status;
        },
      });
    }).pipe(Effect.provide(SecretRequests.layer.pipe(Layer.provide(layerDependencies))));
  });

const singleFile = (saved: { readonly file: string } | { readonly files: unknown }) =>
  "file" in saved ? saved.file : assert.fail("expected a single file");

const valuesOf = (stored: Map<string, Uint8Array>) =>
  Array.from(stored.entries())
    .filter(([name]) => name !== "secret-request-salt")
    .map(([, bytes]) => new TextDecoder().decode(bytes));

it.effect("a saved answer becomes a one-use ref, and the thread only learns it was saved", () =>
  withService(({ service, stored, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      assert.equal(dispatched.length, 1);
      assert.include(dispatched[0] as object, {
        type: "secret_request.record",
        secretStatus: "saved",
        url: "https://github.com/settings/tokens",
      });
      assert.notInclude(Object.values(dispatched[0] as object).map(String), "ghp_secret");

      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      assert.isFalse(valuesOf(stored).some((value) => value.includes("ghp_secret")));
      const again = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
      assert.include(again.message, "already used");
    }),
  ),
);

it.effect("a secret provider reference is read once and saved like a typed value", () =>
  withService(({ service, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: {
          type: "reference",
          reference: { provider: vault, reference: "fake://github/token" },
        },
      });
      assert.include(dispatched[0] as object, { secretStatus: "saved" });
      assert.notInclude(JSON.stringify(dispatched), "fake://");
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_from_vault");
    }),
  ),
);

it.effect(
  "an unreadable reference leaves the request pending, and a retry after unlocking works",
  () => {
    const { state, layer } = fakeVault();
    state.unlocked = false;
    return withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          const reference = { provider: vault, reference: "fake://github/token" };
          const locked = yield* service
            .answer({ threadId, turnItemId, answer: { type: "reference", reference } })
            .pipe(Effect.flip);
          assert.equal(locked.reason, "reference_unreadable");
          assert.include(locked.message, '"Vault"');
          assert.deepEqual(dispatched, []);
          assert.deepEqual(valuesOf(stored), []);

          state.unlocked = true;
          yield* service.answer({ threadId, turnItemId, answer: { type: "reference", reference } });
          const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
          assert.equal(yield* service.consume({ ref, projectId }), "ghp_from_vault");
        }),
      { resolver: layer },
    );
  },
);

it.effect("a reference to a secret provider that is not configured fails", () =>
  withService(({ service, dispatched }) =>
    Effect.gen(function* () {
      const error = yield* service
        .answer({
          threadId,
          turnItemId,
          answer: {
            type: "reference",
            reference: {
              // Also an Object.prototype key, which must not pass for a configured provider.
              provider: SecretProviderId.make("constructor"),
              reference: "fake://github/token",
            },
          },
        })
        .pipe(Effect.flip);
      assert.equal(error.reason, "reference_unreadable");
      assert.include(error.message, '"constructor"');
      assert.deepEqual(dispatched, []);
    }),
  ),
);

it.effect("two concurrent uses of one ref hand the value out once", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      const results = yield* Effect.forEach(
        [service.consume({ ref, projectId }), service.consume({ ref, projectId })],
        Effect.result,
        { concurrency: "unbounded" },
      );
      assert.deepEqual(results.map((result) => result._tag).toSorted(), ["Failure", "Success"]);
    }),
  ),
);

it.effect("a batch with a ref that can't be used, or one ref twice, uses none of them", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      for (const refs of [
        [ref, SecretRef.make(ref.replace(/.$/, (last) => (last === "0" ? "1" : "0")))],
        [ref, ref],
      ]) {
        yield* service.consumeAll({ refs, projectId }).pipe(Effect.flip);
      }
      assert.deepEqual(yield* service.consumeAll({ refs: [ref], projectId }), ["ghp_secret"]);
      const again = yield* service.consumeAll({ refs: [ref], projectId }).pipe(Effect.flip);
      assert.equal(again.reason, "ref_unavailable");
    }),
  ),
);

it.effect("a save that loses to the card closing deletes the value and says so", () =>
  withService(
    ({ service, stored }) =>
      Effect.gen(function* () {
        const error = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        assert.equal(error.reason, "agent_stopped");
        assert.isFalse(valuesOf(stored).some((value) => value.includes("ghp_secret")));
      }),
    { closedFirst: true },
  ),
);

it.effect("a save whose record failed can be saved again", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        const failed = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        assert.equal(failed.reason, "record_failed");
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      }),
    { failedRecords: 1 },
  ),
);

it.effect("a ref only works in the project it was entered for", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      const elsewhere = yield* service
        .consume({ ref, projectId: ProjectId.make("project-other") })
        .pipe(Effect.flip);
      assert.include(elsewhere.message, "does not exist");
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
    }),
  ),
);

it.effect("declining stores nothing, and a request is answered once", () =>
  withService(({ service, stored, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({ threadId, turnItemId, answer: { type: "decline" } });
      assert.deepEqual(valuesOf(stored), []);
      assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));
      const late = yield* service
        .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
        .pipe(Effect.flip);
      assert.include(late.message, "already answered");
      assert.equal(dispatched.length, 1);
      assert.deepEqual(valuesOf(stored), []);
    }),
  ),
);

it.effect("traces and counts a saved answer without ever recording the value", () =>
  Effect.gen(function* () {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const counted = Metric.snapshot.pipe(
      Effect.map((snapshots) => {
        const found = snapshots.find(
          (snapshot) =>
            snapshot.id === "t3_secret_refs_consumed_total" &&
            snapshot.attributes?.result === "used",
        );
        return found?.type === "Counter" ? Number(found.state.count) : 0;
      }),
    );
    const before = yield* counted;
    yield* withService(({ service }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        yield* service.consume({ ref, projectId });
      }),
    ).pipe(Effect.withTracer(tracer));
    assert.equal((yield* counted) - before, 1);
    const recorded = spans.flatMap((span) => [
      span.name,
      ...Array.from(span.attributes.values(), String),
    ]);
    assert.include(recorded, "SecretRequests.answer");
    assert.include(recorded, "SecretRequests.consume");
    assert.isFalse(recorded.some((value) => value.includes("ghp_secret")));
  }),
);

it.effect("works in threads with long ids, such as a delegated subagent's", () => {
  const delegatedThreadId = ThreadId.make(
    `thread:delegated-task:command%3Amcp%3A${"a".repeat(36)}%3Adelegate-task%3Arelease-notes-v0.2.0-${"b".repeat(40)}`,
  );
  return withService(
    ({ service, stored }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId: delegatedThreadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        assert.isTrue(Array.from(stored.keys()).every((name) => name.length < 100));
        const ref = Option.getOrThrow(
          yield* service.savedRef({ threadId: delegatedThreadId, turnItemId }),
        );
        assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      }),
    { threadId: delegatedThreadId },
  );
});

it.effect("refuses an answer once the agent that asked has stopped", () =>
  withService(
    ({ service, stored, dispatched }) =>
      Effect.gen(function* () {
        const late = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        assert.include(late.message, "has stopped");
        assert.deepEqual(valuesOf(stored), []);
        assert.equal(dispatched.length, 0);
      }),
    { runStatus: "completed" },
  ),
);

it.effect("a used value that cannot be deleted is not handed out", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        const failed = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
        assert.include(failed.message, "Could not use");
      }),
    { removeFails: true },
  ),
);

const SECRET_FILE_TTL_MS = 24 * 60 * 60 * 1000;
const BASE_TEST_TIME_MS = 1_700_000_000_000;

const acquireSecretFixture = (prefix: string) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture(prefix, { createStateDir: true });
    const serverConfig = yield* makeIsolatedServerConfig(fixture);
    return { fixture, serverConfig };
  });

const makeFifoIfSupported = (fifoPath: string, platform: NodeJS.Platform): boolean => {
  if (platform === "win32") return false;
  try {
    NodeChildProcess.execFileSync("mkfifo", [fifoPath], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

it.effect("a file request moves its value to an owner-only file, once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { fixture, serverConfig } = yield* acquireSecretFixture("secret-files-test-");
    const directory = serverConfig.secretsDir;
    const file = yield* withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "cf_token'$(id)" },
          });
          assert.include(dispatched[0] as object, { secretStatus: "saved", delivery: "file" });
          const file = singleFile(yield* service.saveToFile({ threadId, turnItemId }));
          assert.equal(path.dirname(file), path.join(fixture.stateDir, "secret-request-files"));
          assert.isFalse(yield* fs.exists(path.join(directory, "files")));
          assert.equal(yield* fs.readFileString(file), "cf_token'$(id)");
          assert.deepEqual(valuesOf(stored), []);
          if ((yield* HostProcess.Platform) !== "win32") {
            assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
            assert.equal((yield* fs.stat(path.dirname(file))).mode & 0o777, 0o700);
          }
          // A retried request_secret gets the same file; the value is never a ref again.
          assert.deepEqual(yield* service.saveToFile({ threadId, turnItemId }), { file });
          const ref = SecretRef.make(`secret-ref:${path.basename(file)}`);
          const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
          assert.equal(reused.reason, "ref_unavailable");
          return file;
        }),
      { delivery: "file", directory, serverConfig },
    );

    const { mtime } = yield* fs.stat(file);
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS);
    yield* withService(() => Effect.void, { directory, serverConfig });
    assert.isTrue(yield* fs.exists(file));
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS + 1);
    yield* withService(() => Effect.void, { directory, serverConfig });
    assert.isFalse(yield* fs.exists(file));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a fields request keeps each value apart and delivers one file per field", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { serverConfig } = yield* acquireSecretFixture("secret-files-test-");
    const directory = serverConfig.secretsDir;
    yield* withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          const answer = (values: Record<string, string>) =>
            service.answer({ threadId, turnItemId, answer: { type: "save", values } });
          // An older client answers with one secret; a partial answer is just as wrong.
          for (const wrong of [
            service.answer({ threadId, turnItemId, answer: { type: "save", secret: "pw" } }),
            answer({ email: "qa@acme.dev" }),
            answer({ email: "qa@acme.dev", password: "pw", extra: "x" }),
          ]) {
            assert.equal((yield* wrong.pipe(Effect.flip)).reason, "fields_mismatch");
          }
          assert.deepEqual(valuesOf(stored), []);
          // A failed record removes every field's value, not just the first.
          const failed = yield* answer({ email: "qa@acme.dev", password: "pw" }).pipe(Effect.flip);
          assert.equal(failed.reason, "record_failed");
          assert.deepEqual(valuesOf(stored), []);

          yield* answer({ email: "qa@acme.dev", password: "hunter2" });
          assert.include(dispatched[0] as object, { secretStatus: "saved", delivery: "file" });
          assert.deepEqual((dispatched[0] as { fields?: unknown }).fields, [
            { name: "email", label: "Email" },
            { name: "password", label: "Password" },
          ]);
          assert.notInclude(JSON.stringify(dispatched), "hunter2");
          const saved = yield* service.saveToFile({ threadId, turnItemId });
          assert.isTrue("files" in saved);
          const files = "files" in saved ? saved.files : {};
          assert.deepEqual(Object.keys(files), ["email", "password"]);
          assert.equal(yield* fs.readFileString(files.email ?? ""), "qa@acme.dev");
          assert.equal(yield* fs.readFileString(files.password ?? ""), "hunter2");
          assert.deepEqual(valuesOf(stored), []);
        }),
      {
        delivery: "file",
        directory,
        serverConfig,
        failedRecords: 1,
        fields: [
          { name: "email", label: "Email" },
          { name: "password", label: "Password" },
        ],
      },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("two racing answers to a fields card never mix their values", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { serverConfig } = yield* acquireSecretFixture("secret-files-test-");
    const directory = serverConfig.secretsDir;
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          const answer = (who: string) =>
            service.answer({
              threadId,
              turnItemId,
              answer: { type: "save", values: { email: `${who}@acme.dev`, password: `${who}-pw` } },
            });
          const results = yield* Effect.forEach([answer("a"), answer("b")], Effect.result, {
            concurrency: "unbounded",
          });
          assert.deepEqual(results.map((result) => result._tag).toSorted(), ["Failure", "Success"]);
          const saved = yield* service.saveToFile({ threadId, turnItemId });
          const files = "files" in saved ? saved.files : {};
          const email = yield* fs.readFileString(files.email ?? "");
          const password = yield* fs.readFileString(files.password ?? "");
          assert.equal(password, `${email.split("@")[0]}-pw`);
        }),
      {
        delivery: "file",
        directory,
        serverConfig,
        fields: [
          { name: "email", label: "Email" },
          { name: "password", label: "Password" },
        ],
      },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a fields answer interrupted between two values keeps neither", () =>
  Effect.gen(function* () {
    const firstStored = yield* Deferred.make<void>();
    yield* withService(
      ({ service, stored }) =>
        Effect.gen(function* () {
          const fiber = yield* service
            .answer({
              threadId,
              turnItemId,
              answer: { type: "save", values: { email: "a@acme.dev", password: "a-pw" } },
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(firstStored);
          yield* Fiber.interrupt(fiber);
          assert.deepEqual(valuesOf(stored), []);
        }),
      {
        afterCreate: Deferred.succeed(firstStored, undefined).pipe(Effect.andThen(Effect.never)),
        fields: [
          { name: "email", label: "Email" },
          { name: "password", label: "Password" },
        ],
      },
    );
  }),
);

it.effect("a failed file write keeps the value, so the request can retry", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { fixture, serverConfig } = yield* acquireSecretFixture("secret-files-test-");
    const directory = serverConfig.secretsDir;
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "cf_token" },
          });
          const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
          const name = ref.slice("secret-ref:".length);
          // A non-empty directory where the partial file goes makes the write fail.
          const filesDir = path.join(fixture.stateDir, "secret-request-files");
          yield* fs.makeDirectory(filesDir, { recursive: true, mode: 0o700 });
          const partial = path.join(filesDir, `${name}.partial`);
          yield* fs.makeDirectory(path.join(partial, "block"), { recursive: true });
          const failed = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
          assert.equal(failed.reason, "store_failed");
          yield* fs.remove(partial, { recursive: true });
          const file = singleFile(yield* service.saveToFile({ threadId, turnItemId }));
          assert.equal(yield* fs.readFileString(file), "cf_token");
        }),
      { delivery: "file", directory, serverConfig },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "refuses a group- or world-writable delivery directory with an actionable error and never tightens it",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { fixture, serverConfig } = yield* acquireSecretFixture("secret-files-unsafe-dir-");
      const directory = serverConfig.secretsDir;
      const filesDir = path.join(fixture.stateDir, "secret-request-files");
      yield* fs.makeDirectory(filesDir, { recursive: true });
      yield* Effect.promise(() => NodeFSP.chmod(filesDir, 0o775));

      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            yield* service.answer({
              threadId,
              turnItemId,
              answer: { type: "save", secret: "cf_token" },
            });
            const saveError = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
            assert.equal(saveError.reason, "store_failed");
            assert.include(saveError.message, filesDir);
            assert.match(saveError.message, /owned by the current user/i);
            assert.match(saveError.message, /not writable by group or others/i);

            const pastedError = yield* service
              .savePasted({
                threadId,
                requestNamespace: "mcp",
                requestKey: "req-unsafe-dir",
                value: "pasted_token",
              })
              .pipe(Effect.flip);
            assert.equal(pastedError.reason, "store_failed");
            assert.include(pastedError.message, filesDir);
            assert.match(pastedError.message, /owned by the current user/i);
            assert.match(pastedError.message, /not writable by group or others/i);
          }),
        { delivery: "file", directory, serverConfig },
      );

      // The refusal must never silently tighten a directory someone else could write.
      assert.equal((yield* Effect.promise(() => NodeFSP.stat(filesDir))).mode & 0o777, 0o775);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "refuses to adopt a look-alike delivery directory whose on-disk name differs from secret-request-files (R-L2-K)",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { fixture, serverConfig } = yield* acquireSecretFixture("secret-files-lookalike-");
      const directory = serverConfig.secretsDir;
      const lookalikeDir = path.join(fixture.stateDir, "\u017fecret-request-files");
      const expectedDir = path.join(fixture.stateDir, "secret-request-files");
      NodeFS.mkdirSync(lookalikeDir, { recursive: true, mode: 0o700 });
      // Only case/Unicode-folding filesystems (such as Darwin APFS) alias the look-alike to the expected name.
      if (!NodeFS.existsSync(expectedDir)) {
        return;
      }

      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            yield* service.answer({
              threadId,
              turnItemId,
              answer: { type: "save", secret: "DELIVERED_SECRET" },
            });
            const saveError = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
            assert.equal(saveError.reason, "store_failed");
            assert.include(saveError.message, expectedDir);

            const pastedError = yield* service
              .savePasted({
                threadId,
                requestNamespace: "mcp",
                requestKey: "req-lookalike",
                value: "DELIVERED_SECRET",
              })
              .pipe(Effect.flip);
            assert.equal(pastedError.reason, "store_failed");
            assert.include(pastedError.message, expectedDir);
          }),
        { delivery: "file", directory, serverConfig },
      );

      // Nothing was delivered into the look-alike directory.
      assert.deepEqual(NodeFS.readdirSync(lookalikeDir), []);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a file is not delivered while its stored copy cannot be removed", () =>
  Effect.gen(function* () {
    const { serverConfig } = yield* acquireSecretFixture("secret-files-test-");
    const directory = serverConfig.secretsDir;
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "cf_token" },
          });
          const first = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
          assert.equal(first.reason, "consume_failed");
          // A retry finds the file but still will not hand it out until the removal works.
          const retried = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
          assert.equal(retried.reason, "consume_failed");
        }),
      { delivery: "file", directory, serverConfig, removeFails: true },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a secret the card promised to keep from the agent is never written to a file", () =>
  withService(({ service, stored }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const refused = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
      assert.equal(refused.reason, "not_a_file_request");
      assert.isTrue(valuesOf(stored).some((value) => value.includes("ghp_secret")));
    }),
  ),
);

it.effect("a pasted secret goes straight to an owner-only file, with no card", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { fixture, serverConfig } = yield* acquireSecretFixture("secret-files-test-");
    const directory = serverConfig.secretsDir;
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const pasted = "4829'$(id) 16";
    const file = yield* withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          const file = yield* service.savePasted({
            threadId,
            requestNamespace: "session-a",
            requestKey: "key-1",
            value: pasted,
          });
          assert.equal(path.dirname(file), path.join(fixture.stateDir, "secret-request-files"));
          assert.isFalse(yield* fs.exists(path.join(directory, "files")));
          assert.match(path.basename(file), /^[0-9a-f]{32}$/);
          assert.equal(yield* fs.readFileString(file), pasted);
          if ((yield* HostProcess.Platform) !== "win32") {
            assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
            assert.equal((yield* fs.stat(path.dirname(file))).mode & 0o777, 0o700);
          }
          // No card and no stored copy: the thread never hears of it.
          assert.deepEqual(dispatched, []);
          assert.deepEqual(valuesOf(stored), []);
          // A retry with the same key gets the same file, unchanged even if the value differs.
          assert.equal(
            yield* service.savePasted({
              threadId,
              requestNamespace: "session-a",
              requestKey: "key-1",
              value: "other",
            }),
            file,
          );
          assert.equal(yield* fs.readFileString(file), pasted);
          // Another key, or the same key from another provider session, gets its own file.
          const other = yield* service.savePasted({
            threadId,
            requestNamespace: "session-a",
            requestKey: "key-2",
            value: "x",
          });
          assert.notEqual(other, file);
          const otherSession = yield* service.savePasted({
            threadId,
            requestNamespace: "session-b",
            requestKey: "key-1",
            value: "y",
          });
          assert.notEqual(otherSession, file);
          assert.equal(yield* fs.readFileString(file), pasted);
          // Its name is not a ref to the value.
          const ref = SecretRef.make(`secret-ref:${path.basename(file)}`);
          const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
          assert.equal(reused.reason, "ref_unavailable");
          return file;
        }).pipe(Effect.withTracer(tracer)),
      { directory, serverConfig },
    );
    const recorded = spans.flatMap((span) => [
      span.name,
      ...Array.from(span.attributes.values(), String),
    ]);
    assert.include(recorded, "SecretRequests.savePasted");
    assert.isFalse(recorded.some((value) => value.includes("4829")));

    const { mtime } = yield* fs.stat(file);
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS);
    yield* withService(() => Effect.void, { directory, serverConfig });
    assert.isTrue(yield* fs.exists(file));
    yield* TestClock.setTime(Option.getOrThrow(mtime).getTime() + SECRET_FILE_TTL_MS + 1);
    yield* withService(() => Effect.void, { directory, serverConfig });
    assert.isFalse(yield* fs.exists(file));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a pasted secret keeps its exact bytes from the tool input to the file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { serverConfig } = yield* acquireSecretFixture("secret-files-test-");
    const directory = serverConfig.secretsDir;
    const pasted = "  pa ss\tword\t ";
    const input = yield* decodeSecretInput({
      label: "Staging password",
      reason: "Signs in the QA account.",
      value: pasted,
    });
    assert.equal(input.value, pasted);
    const empty = decodeSecretInputExit({
      label: "Staging password",
      reason: "Signs in the QA account.",
      value: "",
    });
    assert.isTrue(Exit.isFailure(empty));
    for (const url of ["https://?state=x", "javascript:alert(1)"]) {
      assert.isTrue(
        Exit.isFailure(decodeSecretInputExit({ label: "Code", reason: "Sign in.", url })),
        url,
      );
    }
    const file = yield* withService(
      ({ service }) =>
        service.savePasted({
          threadId,
          requestNamespace: "session-a",
          requestKey: "key-1",
          value: input.value!,
        }),
      { directory, serverConfig },
    );
    assert.equal(yield* fs.readFileString(file), pasted);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("file delivery refuses without ServerConfig and never falls back to secrets/files", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { serverConfig } = yield* acquireSecretFixture("secret-files-no-config-");
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          const failedPasted = yield* service
            .savePasted({
              threadId,
              requestNamespace: "session-a",
              requestKey: "key-1",
              value: "4829",
            })
            .pipe(Effect.flip);
          assert.equal(failedPasted.reason, "store_failed");

          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "cf_token" },
          });
          const failedSaved = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
          assert.equal(failedSaved.reason, "store_failed");
        }),
      { delivery: "file", directory: serverConfig.secretsDir },
    );
    assert.isFalse(yield* fs.exists(path.join(serverConfig.secretsDir, "files")));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "honors proved unexpired legacy V1 paths on retry without copying, and refuses expired, unsafe, or V2-fenced legacy paths",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { fixture, serverConfig } = yield* acquireSecretFixture("secret-files-legacy-");
      const legacySecretsDir = serverConfig.secretsDir;
      const legacyFilesDir = path.join(legacySecretsDir, "files");
      const relocatedDir = path.join(fixture.stateDir, "secret-request-files");
      yield* fs.makeDirectory(legacyFilesDir, { recursive: true, mode: 0o700 });
      yield* TestClock.setTime(BASE_TEST_TIME_MS);

      // Compute exact deterministic filenames for both a file card and a pasted secret.
      const { savedName, pastedName } = yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            yield* service.answer({
              threadId,
              turnItemId,
              answer: { type: "save", secret: "seed" },
            });
            const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
            const pastedFile = yield* service.savePasted({
              threadId,
              requestNamespace: "session-legacy",
              requestKey: "key-legacy",
              value: "seed-pasted",
            });
            yield* fs.remove(pastedFile, { force: true });
            return {
              savedName: ref.slice("secret-ref:".length),
              pastedName: path.basename(pastedFile),
            };
          }),
        { delivery: "file", directory: legacySecretsDir, serverConfig },
      );

      // Seed live legacy V1 files (mode 0o600, mtime = BASE_TEST_TIME_MS).
      const legacySavedPath = path.join(legacyFilesDir, savedName);
      const legacyPastedPath = path.join(legacyFilesDir, pastedName);
      NodeFS.writeFileSync(legacySavedPath, "legacy-saved-token", { mode: 0o600 });
      NodeFS.chmodSync(legacySavedPath, 0o600);
      NodeFS.utimesSync(legacySavedPath, BASE_TEST_TIME_MS / 1000, BASE_TEST_TIME_MS / 1000);
      NodeFS.writeFileSync(legacyPastedPath, "legacy-pasted-token", { mode: 0o600 });
      NodeFS.chmodSync(legacyPastedPath, 0o600);
      NodeFS.utimesSync(legacyPastedPath, BASE_TEST_TIME_MS / 1000, BASE_TEST_TIME_MS / 1000);

      // Retry in V1 returns exact legacy paths without copying to secret-request-files/.
      yield* withService(
        ({ service, stored }) =>
          Effect.gen(function* () {
            yield* service.answer({
              threadId,
              turnItemId,
              answer: { type: "save", secret: "new-saved-token" },
            });
            const delivered = singleFile(yield* service.saveToFile({ threadId, turnItemId }));
            assert.equal(delivered, legacySavedPath);
            assert.equal(yield* fs.readFileString(delivered), "legacy-saved-token");
            assert.deepEqual(valuesOf(stored), []);
            assert.isFalse(yield* fs.exists(path.join(relocatedDir, savedName)));

            const deliveredPasted = yield* service.savePasted({
              threadId,
              requestNamespace: "session-legacy",
              requestKey: "key-legacy",
              value: "new-pasted-token",
            });
            assert.equal(deliveredPasted, legacyPastedPath);
            assert.equal(yield* fs.readFileString(deliveredPasted), "legacy-pasted-token");
            assert.isFalse(yield* fs.exists(path.join(relocatedDir, pastedName)));

            // Expire the legacy file's mtime inside the running service (without advancing the
            // hourly sweep timer): expired legacy file must NOT be honored.
            const expiredTimeSec = (BASE_TEST_TIME_MS - SECRET_FILE_TTL_MS - 5000) / 1000;
            NodeFS.utimesSync(legacySavedPath, expiredTimeSec, expiredTimeSec);
            const expiredRetry = yield* service
              .saveToFile({ threadId, turnItemId })
              .pipe(Effect.flip);
            assert.equal(expiredRetry.reason, "ref_unavailable");
          }),
        { delivery: "file", directory: legacySecretsDir, serverConfig },
      );

      // Expired legacy files are never returned; savePasted writes fresh to relocated dir.
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            const expiredTimeSec = (BASE_TEST_TIME_MS - SECRET_FILE_TTL_MS - 5000) / 1000;
            NodeFS.writeFileSync(legacySavedPath, "legacy-saved-token", { mode: 0o600 });
            NodeFS.chmodSync(legacySavedPath, 0o600);
            NodeFS.utimesSync(legacySavedPath, expiredTimeSec, expiredTimeSec);
            NodeFS.writeFileSync(legacyPastedPath, "legacy-pasted-token", { mode: 0o600 });
            NodeFS.chmodSync(legacyPastedPath, 0o600);
            NodeFS.utimesSync(legacyPastedPath, expiredTimeSec, expiredTimeSec);

            const failed = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
            assert.equal(failed.reason, "ref_unavailable");

            const freshPasted = yield* service.savePasted({
              threadId,
              requestNamespace: "session-legacy",
              requestKey: "key-legacy",
              value: "post-expiry-pasted",
            });
            assert.equal(freshPasted, path.join(relocatedDir, pastedName));
            assert.equal(yield* fs.readFileString(freshPasted), "post-expiry-pasted");
          }),
        {
          delivery: "file",
          directory: legacySecretsDir,
          serverConfig,
          initialSecretStatus: "saved",
        },
      );

      // Symlink at legacy file path is refused cleanly.
      const decoy = path.join(fixture.fixtureRoot, "decoy.txt");
      NodeFS.writeFileSync(decoy, "decoy", { mode: 0o600 });
      yield* fs.remove(legacySavedPath, { force: true });
      NodeFS.symlinkSync(decoy, legacySavedPath);
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            const refused = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
            assert.equal(refused.reason, "store_failed");
          }),
        {
          delivery: "file",
          directory: legacySecretsDir,
          serverConfig,
          initialSecretStatus: "saved",
        },
      );

      // In V2 layout (secrets is a regular-file fence + secrets-v2 dir + phase "v2" marker),
      // legacy secrets/files is never probed and new files publish to secret-request-files/.
      yield* fs.remove(legacySecretsDir, { recursive: true, force: true });
      NodeFS.writeFileSync(legacySecretsDir, "v2-fence\n", { mode: 0o600 });
      const v2Dir = path.join(fixture.stateDir, "secrets-v2");
      yield* fs.makeDirectory(v2Dir, { recursive: true, mode: 0o700 });
      NodeFS.writeFileSync(
        path.join(fixture.stateDir, "secret-store-layout.json"),
        JSON.stringify({ version: 1, phase: "v2" }),
        { mode: 0o600 },
      );
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            yield* service.answer({
              threadId,
              turnItemId,
              answer: { type: "save", secret: "v2-token" },
            });
            const file = singleFile(yield* service.saveToFile({ threadId, turnItemId }));
            assert.equal(path.dirname(file), relocatedDir);
            assert.equal(yield* fs.readFileString(file), "v2-token");
          }),
        { delivery: "file", directory: v2Dir, serverConfig },
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("awaits file sync and rename durability before deleting the stored ref", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { fixture, serverConfig } = yield* acquireSecretFixture("secret-files-durability-");
    const relocatedDir = path.join(fixture.stateDir, "secret-request-files");
    const events: Array<string> = [];
    const actualFsp = yield* Effect.promise(() =>
      vi.importActual<typeof NodeFSP>("node:fs/promises"),
    );
    const realOpen = actualFsp.open;
    const realRename = actualFsp.rename;
    using _openSpy = vi.spyOn(NodeFSP, "open").mockImplementation(async (targetPath, ...rest) => {
      const handle = await realOpen(targetPath, ...rest);
      const targetString = String(targetPath);
      if (targetString.endsWith(".partial")) {
        const realSync = handle.sync.bind(handle);
        handle.sync = async () => {
          await realSync();
          events.push("file-sync");
        };
      } else if (targetString === relocatedDir) {
        const realSync = handle.sync.bind(handle);
        handle.sync = async () => {
          await realSync();
          events.push("dir-sync");
        };
      }
      return handle;
    });
    using _renameSpy = vi.spyOn(NodeFSP, "rename").mockImplementation(async (from, to) => {
      await realRename(from, to);
      if (String(from).endsWith(".partial")) {
        events.push("rename");
      }
    });

    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "durable-secret" },
          });
          const file = singleFile(yield* service.saveToFile({ threadId, turnItemId }));
          assert.equal(path.dirname(file), relocatedDir);
        }),
      {
        delivery: "file",
        directory: serverConfig.secretsDir,
        serverConfig,
        beforeRemove: (name) =>
          Effect.sync(() => {
            if (name.startsWith("secret-request-")) {
              events.push("store-remove");
            }
          }),
      },
    );

    const fileSyncIndex = events.indexOf("file-sync");
    const renameIndex = events.indexOf("rename");
    const removeIndex = events.indexOf("store-remove");
    assert.isAbove(fileSyncIndex, -1);
    assert.isAbove(renameIndex, fileSyncIndex);
    assert.isAbove(removeIndex, renameIndex);
    if ((yield* HostProcess.Platform) !== "win32") {
      const dirSyncIndex = events.indexOf("dir-sync");
      assert.isAbove(dirSyncIndex, renameIndex);
      assert.isAbove(removeIndex, dirSyncIndex);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "sequential disconnect and Stop cuts settle before publish, before ref delete, and after card commit",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { fixture, serverConfig } = yield* acquireSecretFixture("secret-files-cuts-");
      const relocatedDir = path.join(fixture.stateDir, "secret-request-files");

      // Cut 1: interrupt before file publication -> partial cleaned, stored ref kept, reissue publishes.
      {
        const enteredPartialWrite = Promise.withResolvers<void>();
        const releasePartialWrite = Promise.withResolvers<void>();
        let gateNextPartial = true;
        const actualFsp = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        const realOpen = actualFsp.open;
        using _openSpy = vi
          .spyOn(NodeFSP, "open")
          .mockImplementation(async (targetPath, ...rest) => {
            const handle = await realOpen(targetPath, ...rest);
            if (gateNextPartial && String(targetPath).endsWith(".partial")) {
              gateNextPartial = false;
              const realSync = handle.sync.bind(handle);
              handle.sync = async () => {
                enteredPartialWrite.resolve();
                await releasePartialWrite.promise;
                await realSync().catch(() => {});
              };
            }
            return handle;
          });

        yield* withService(
          ({ service, stored, setSecretStatus }) =>
            Effect.gen(function* () {
              yield* service.answer({
                threadId,
                turnItemId,
                answer: { type: "save", secret: "cut-1-secret" },
              });
              const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
              const fileName = ref.slice("secret-ref:".length);
              const partialPath = path.join(relocatedDir, `${fileName}.partial`);
              const finalPath = path.join(relocatedDir, fileName);

              const fiber = yield* service
                .saveToFile({ threadId, turnItemId })
                .pipe(
                  Effect.ensuring(
                    Effect.sync(() =>
                      enteredPartialWrite.reject(
                        new Error(
                          "saveToFile finished without calling handle.sync on partial file",
                        ),
                      ),
                    ),
                  ),
                  Effect.forkChild,
                );
              yield* Effect.promise(() => enteredPartialWrite.promise);
              yield* Fiber.interrupt(fiber);
              releasePartialWrite.resolve();
              const interruptExit = yield* Fiber.await(fiber);
              assert.isTrue(Exit.isFailure(interruptExit));
              assert.isFalse(yield* fs.exists(partialPath));
              assert.isFalse(yield* fs.exists(finalPath));
              assert.isTrue(valuesOf(stored).some((value) => value.includes("cut-1-secret")));

              // Reissue publishes cleanly to the relocated directory.
              const published = singleFile(yield* service.saveToFile({ threadId, turnItemId }));
              assert.equal(published, finalPath);
              assert.equal(yield* fs.readFileString(published), "cut-1-secret");
              assert.deepEqual(valuesOf(stored), []);

              // If Stop cancelled the card instead of saving it, reissue fails terminally.
              setSecretStatus("cancelled");
              const cancelled = yield* service
                .saveToFile({ threadId, turnItemId })
                .pipe(Effect.flip);
              assert.equal(cancelled.reason, "not_a_file_request");
            }),
          { delivery: "file", directory: serverConfig.secretsDir, serverConfig },
        );
      }

      // Cut 2: interrupt AFTER file publication and BEFORE stored-ref deletion ->
      // file stays valid, reissue returns the exact same path and finishes ref deletion.
      {
        const enteredRemove = yield* Deferred.make<void>();
        let gateFirstRemove = true;
        yield* withService(
          ({ service, stored }) =>
            Effect.gen(function* () {
              yield* service.answer({
                threadId,
                turnItemId,
                answer: { type: "save", secret: "cut-2-secret" },
              });
              const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
              const expectedFile = path.join(relocatedDir, ref.slice("secret-ref:".length));
              yield* fs.remove(expectedFile, { force: true });

              const fiber = yield* service
                .saveToFile({ threadId, turnItemId })
                .pipe(Effect.forkChild);
              yield* Deferred.await(enteredRemove);
              yield* Fiber.interrupt(fiber);

              // File is already durably published, stored ref is still present.
              assert.equal(yield* fs.readFileString(expectedFile), "cut-2-secret");
              assert.isTrue(valuesOf(stored).some((value) => value.includes("cut-2-secret")));

              // Reissue returns the exact same path and deletes the stored ref.
              const retried = singleFile(yield* service.saveToFile({ threadId, turnItemId }));
              assert.equal(retried, expectedFile);
              assert.deepEqual(valuesOf(stored), []);

              // Cut 3 (lost result delivery after full completion): reissue still returns same path.
              const reissuedAfterResultLoss = singleFile(
                yield* service.saveToFile({ threadId, turnItemId }),
              );
              assert.equal(reissuedAfterResultLoss, expectedFile);
            }),
          {
            delivery: "file",
            directory: serverConfig.secretsDir,
            serverConfig,
            beforeRemove: (name) =>
              gateFirstRemove && name.startsWith("secret-request-")
                ? Effect.sync(() => {
                    gateFirstRemove = false;
                  }).pipe(
                    Effect.andThen(Deferred.succeed(enteredRemove, undefined)),
                    Effect.andThen(Effect.never),
                  )
                : Effect.void,
          },
        );
      }

      // Cut 3a: answer commits "saved", then dispatch result delivery fails ->
      // stored value is KEPT so savedRef / saveToFile / consume still succeed.
      yield* withService(
        ({ service, stored }) =>
          Effect.gen(function* () {
            const failed = yield* service
              .answer({
                threadId,
                turnItemId,
                answer: { type: "save", secret: "cut-3-committed-secret" },
              })
              .pipe(Effect.flip);
            assert.equal(failed.reason, "record_failed");
            assert.isTrue(
              valuesOf(stored).some((value) => value.includes("cut-3-committed-secret")),
            );
            const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
            assert.equal(yield* service.consume({ ref, projectId }), "cut-3-committed-secret");
          }),
        { directory: serverConfig.secretsDir, serverConfig, failAfterCommit: true },
      );

      // Cut 3b: answer commits "saved" and is interrupted mid-dispatch ->
      // stored value is KEPT and waiting callers/permits do not block interruption.
      {
        const dispatchCommitted = yield* Deferred.make<void>();
        const waiterArrived = yield* Deferred.make<void>();
        yield* withService(
          ({ service, stored }) =>
            Effect.gen(function* () {
              const fiber = yield* service
                .answer({
                  threadId,
                  turnItemId,
                  answer: { type: "save", secret: "cut-3-interrupted-secret" },
                })
                .pipe(Effect.forkChild);
              yield* Deferred.await(dispatchCommitted);
              // A second caller waiting on answerLock is also interrupted promptly (Stop never hangs).
              const waiter = yield* service
                .answer({
                  threadId,
                  turnItemId,
                  answer: { type: "decline" },
                })
                .pipe(
                  Effect.provideService(SecretRequests.AnswerLockObserver, () => {
                    Deferred.doneUnsafe(waiterArrived, Exit.void);
                  }),
                  Effect.forkChild,
                );
              yield* Deferred.await(waiterArrived);
              yield* Fiber.interrupt(waiter);
              yield* Fiber.interrupt(fiber);
              assert.isTrue(
                valuesOf(stored).some((value) => value.includes("cut-3-interrupted-secret")),
              );
              const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
              assert.equal(yield* service.consume({ ref, projectId }), "cut-3-interrupted-secret");
            }),
          {
            directory: serverConfig.secretsDir,
            serverConfig,
            onDispatch: () =>
              Deferred.succeed(dispatchCommitted, undefined).pipe(Effect.andThen(Effect.never)),
          },
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "sweepExpiredFiles cleans proved expired files in both relocated and legacy V1 roots while leaving unknown, symlink, and FIFO entries untouched",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { fixture, serverConfig } = yield* acquireSecretFixture("secret-files-sweep-");
      const relocatedDir = path.join(fixture.stateDir, "secret-request-files");
      const legacyFilesDir = path.join(serverConfig.secretsDir, "files");
      yield* fs.makeDirectory(relocatedDir, { recursive: true, mode: 0o700 });
      yield* fs.makeDirectory(legacyFilesDir, { recursive: true, mode: 0o700 });

      const externalTarget = path.join(fixture.fixtureRoot, "external-target.txt");
      NodeFS.writeFileSync(externalTarget, "keep-me", { mode: 0o600 });
      const expiredSec = (BASE_TEST_TIME_MS - SECRET_FILE_TTL_MS - 10_000) / 1000;
      const liveSec = (BASE_TEST_TIME_MS - 60_000) / 1000;
      NodeFS.utimesSync(externalTarget, expiredSec, expiredSec);

      const platform = yield* HostProcess.Platform;
      for (const dir of [relocatedDir, legacyFilesDir]) {
        const expiredFile = path.join(dir, "a".repeat(32));
        const expiredPartial = path.join(dir, `${"b".repeat(32)}.partial`);
        const liveFile = path.join(dir, "c".repeat(32));
        const unknownFile = path.join(dir, "operator-note.txt");
        const symlinkEntry = path.join(dir, "d".repeat(32));
        NodeFS.writeFileSync(expiredFile, "old", { mode: 0o600 });
        NodeFS.chmodSync(expiredFile, 0o600);
        NodeFS.utimesSync(expiredFile, expiredSec, expiredSec);
        NodeFS.writeFileSync(expiredPartial, "old-partial", { mode: 0o600 });
        NodeFS.chmodSync(expiredPartial, 0o600);
        NodeFS.utimesSync(expiredPartial, expiredSec, expiredSec);
        NodeFS.writeFileSync(liveFile, "live", { mode: 0o600 });
        NodeFS.chmodSync(liveFile, 0o600);
        NodeFS.utimesSync(liveFile, liveSec, liveSec);
        NodeFS.writeFileSync(unknownFile, "unknown", { mode: 0o600 });
        NodeFS.utimesSync(unknownFile, expiredSec, expiredSec);
        NodeFS.symlinkSync(externalTarget, symlinkEntry);
        makeFifoIfSupported(path.join(dir, "e".repeat(32)), platform);
      }

      yield* TestClock.setTime(BASE_TEST_TIME_MS);
      yield* withService(() => Effect.void, {
        directory: serverConfig.secretsDir,
        serverConfig,
      });

      assert.equal(yield* fs.readFileString(externalTarget), "keep-me");
      for (const dir of [relocatedDir, legacyFilesDir]) {
        assert.isFalse(yield* fs.exists(path.join(dir, "a".repeat(32))));
        assert.isFalse(yield* fs.exists(path.join(dir, `${"b".repeat(32)}.partial`)));
        assert.isTrue(yield* fs.exists(path.join(dir, "c".repeat(32))));
        assert.isTrue(yield* fs.exists(path.join(dir, "operator-note.txt")));
        assert.isTrue(NodeFS.lstatSync(path.join(dir, "d".repeat(32))).isSymbolicLink());
        if (platform !== "win32") {
          assert.isTrue(NodeFS.lstatSync(path.join(dir, "e".repeat(32))).isFIFO());
        }
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "classifyLegacySecretsDirectory is read-only and cleanLegacySecretsDirectory requires an exclusive layout lease and removes nothing while blocked",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { fixture, serverConfig } = yield* acquireSecretFixture("secret-files-preflight-");
      const secretsDir = serverConfig.secretsDir;
      const legacyFilesDir = path.join(secretsDir, "files");
      const relocatedDir = path.join(fixture.stateDir, "secret-request-files");
      yield* fs.makeDirectory(legacyFilesDir, { recursive: true, mode: 0o700 });
      yield* fs.makeDirectory(relocatedDir, { recursive: true, mode: 0o700 });

      const expiredSec = (BASE_TEST_TIME_MS - SECRET_FILE_TTL_MS - 10_000) / 1000;
      const liveSec = (BASE_TEST_TIME_MS - 60_000) / 1000;

      // Live relocated delivery MUST NOT block upgrade or downgrade.
      const relocatedLive = path.join(relocatedDir, "9".repeat(32));
      NodeFS.writeFileSync(relocatedLive, "relocated-live", { mode: 0o600 });
      NodeFS.chmodSync(relocatedLive, 0o600);
      NodeFS.utimesSync(relocatedLive, liveSec, liveSec);

      // Valid secret record + stale UUID temp + empty Codex lease dir + live & expired legacy files.
      const validRecord = path.join(secretsDir, "secret-request-salt.bin");
      const staleUuidTemp = path.join(
        secretsDir,
        "secret-request-salt.bin.123e4567-e89b-42d3-a456-426614174000.tmp",
      );
      const emptyLeaseDir = path.join(secretsDir, `provider-auth-${"a".repeat(64)}.bin.lock`);
      const expiredLegacy = path.join(legacyFilesDir, "1".repeat(32));
      const liveLegacy = path.join(legacyFilesDir, "2".repeat(32));

      NodeFS.writeFileSync(validRecord, "record-bytes", { mode: 0o600 });
      NodeFS.chmodSync(validRecord, 0o600);
      NodeFS.writeFileSync(staleUuidTemp, "partial-temp", { mode: 0o600 });
      NodeFS.chmodSync(staleUuidTemp, 0o600);
      NodeFS.mkdirSync(emptyLeaseDir, { mode: 0o700 });
      NodeFS.writeFileSync(expiredLegacy, "expired-legacy", { mode: 0o600 });
      NodeFS.chmodSync(expiredLegacy, 0o600);
      NodeFS.utimesSync(expiredLegacy, expiredSec, expiredSec);
      NodeFS.writeFileSync(liveLegacy, "live-legacy", { mode: 0o600 });
      NodeFS.chmodSync(liveLegacy, 0o600);
      NodeFS.utimesSync(liveLegacy, liveSec, liveSec);

      // 1. Read-only classification reports blockers and cleanable artifacts without modifying disk.
      const classified = yield* SecretRequests.classifyLegacySecretsDirectory({
        secretsDir,
        nowMs: BASE_TEST_TIME_MS,
      });
      assert.equal(classified.status, "blocked");
      assert.deepEqual(classified.blockers, [{ reason: "live_legacy_delivery", path: liveLegacy }]);
      assert.deepEqual(classified.expiredLegacyFiles, [expiredLegacy]);
      assert.deepEqual(classified.staleTemps, [staleUuidTemp]);
      assert.deepEqual(classified.staleLocks, [emptyLeaseDir]);
      assert.isFalse(classified.removableFilesDir);
      assert.isTrue(yield* fs.exists(expiredLegacy));
      assert.isTrue(yield* fs.exists(staleUuidTemp));
      assert.isTrue(yield* fs.exists(emptyLeaseDir));
      assert.isTrue(yield* fs.exists(liveLegacy));

      // 2. Cleanup refuses a shared lease and removes nothing.
      const sharedLease = acquireLayoutLock(fixture.stateDir, {
        mode: "shared",
        busyTimeoutMs: 0,
        createIfMissing: true,
      });
      try {
        const sharedErr = yield* SecretRequests.cleanLegacySecretsDirectory({
          stateDir: fixture.stateDir,
          secretsDir,
          owner: "vault-l4-migration",
          layoutLease: sharedLease,
          nowMs: BASE_TEST_TIME_MS + SECRET_FILE_TTL_MS + 1,
        }).pipe(Effect.flip);
        assert.equal(sharedErr.reason, "store_failed");
      } finally {
        sharedLease.release();
      }
      assert.isTrue(yield* fs.exists(expiredLegacy));
      assert.isTrue(yield* fs.exists(staleUuidTemp));
      assert.isTrue(yield* fs.exists(emptyLeaseDir));

      // 3. Cleanup with an exclusive lease removes NOTHING when blocked by a live legacy delivery.
      const exclusiveLease = acquireLayoutLock(fixture.stateDir, {
        mode: "exclusive",
        busyTimeoutMs: 0,
        createIfMissing: true,
      });
      try {
        const blockedCleanup = yield* SecretRequests.cleanLegacySecretsDirectory({
          stateDir: fixture.stateDir,
          secretsDir,
          owner: "vault-l4-migration",
          layoutLease: exclusiveLease,
          nowMs: BASE_TEST_TIME_MS,
        });
        assert.equal(blockedCleanup.status, "blocked");
        assert.deepEqual(blockedCleanup.blockers, [
          { reason: "live_legacy_delivery", path: liveLegacy },
        ]);
        assert.deepEqual(blockedCleanup.retiredExpiredFiles, []);
        assert.deepEqual(blockedCleanup.removedStaleTemps, []);
        assert.deepEqual(blockedCleanup.removedStaleLocks, []);
        assert.isFalse(blockedCleanup.removedFilesDir);
        assert.isTrue(yield* fs.exists(expiredLegacy));
        assert.isTrue(yield* fs.exists(staleUuidTemp));
        assert.isTrue(yield* fs.exists(emptyLeaseDir));
        assert.isTrue(yield* fs.exists(liveLegacy));
        assert.isTrue(yield* fs.exists(validRecord));
        assert.isTrue(yield* fs.exists(relocatedLive));

        // 4. After legacy delivery expires, locked cleanup retires expired files, temps, empty locks, and empty secrets/files/.
        const cleaned = yield* SecretRequests.cleanLegacySecretsDirectory({
          stateDir: fixture.stateDir,
          secretsDir,
          owner: "vault-l4-migration",
          layoutLease: exclusiveLease,
          nowMs: BASE_TEST_TIME_MS + SECRET_FILE_TTL_MS + 1,
        });
        assert.equal(cleaned.status, "ready");
        assert.deepEqual(cleaned.blockers, []);
        assert.deepEqual(cleaned.retiredExpiredFiles, [expiredLegacy, liveLegacy]);
        assert.deepEqual(cleaned.removedStaleTemps, [staleUuidTemp]);
        assert.deepEqual(cleaned.removedStaleLocks, [emptyLeaseDir]);
        assert.isTrue(cleaned.removedFilesDir);
        assert.isFalse(yield* fs.exists(legacyFilesDir));
        assert.isFalse(yield* fs.exists(staleUuidTemp));
        assert.isFalse(yield* fs.exists(emptyLeaseDir));
        assert.isTrue(yield* fs.exists(validRecord));
        assert.isTrue(yield* fs.exists(relocatedLive));

        // 5. Unknown non-records, symlinks, FIFOs, non-empty lease dirs, and unreadable entries block and stay untouched.
        const unknownArtifact = path.join(secretsDir, "unexpected.txt");
        const externalFile = path.join(fixture.fixtureRoot, "outside.txt");
        const symlinkEntry = path.join(secretsDir, "link.bin");
        const nonEmptyLeaseDir = path.join(secretsDir, `provider-auth-${"b".repeat(64)}.bin.lock`);
        const nonEmptyLeaseChild = path.join(nonEmptyLeaseDir, "extra");
        const fifoEntry = path.join(secretsDir, "fifo.bin");
        NodeFS.writeFileSync(unknownArtifact, "operator-owned", { mode: 0o600 });
        NodeFS.writeFileSync(externalFile, "outside", { mode: 0o600 });
        NodeFS.symlinkSync(externalFile, symlinkEntry);
        NodeFS.mkdirSync(nonEmptyLeaseDir, { mode: 0o700 });
        NodeFS.writeFileSync(nonEmptyLeaseChild, "keep", { mode: 0o600 });
        const platform = yield* HostProcess.Platform;
        const createdFifo = makeFifoIfSupported(fifoEntry, platform);

        const unreadableRecord = path.join(secretsDir, "unreadable.bin");
        const canTestUnreadable =
          platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;
        if (canTestUnreadable) {
          NodeFS.writeFileSync(unreadableRecord, "locked", { mode: 0o000 });
          NodeFS.chmodSync(unreadableRecord, 0o000);
        }

        try {
          const third = yield* SecretRequests.classifyLegacySecretsDirectory({
            secretsDir,
            nowMs: BASE_TEST_TIME_MS + SECRET_FILE_TTL_MS + 1,
          });
          assert.equal(third.status, "blocked");
          const reasonByPath = new Map(
            third.blockers.map((blocker) => [blocker.path, blocker.reason]),
          );
          assert.equal(reasonByPath.get(unknownArtifact), "unknown_artifact");
          assert.equal(reasonByPath.get(symlinkEntry), "symlink");
          assert.equal(reasonByPath.get(nonEmptyLeaseDir), "non_empty_lease_dir");
          if (createdFifo) {
            assert.equal(reasonByPath.get(fifoEntry), "special_file");
          }
          if (canTestUnreadable) {
            assert.equal(reasonByPath.get(unreadableRecord), "unreadable");
          }
          // None of the blocking entries were removed or modified.
          assert.equal(yield* fs.readFileString(unknownArtifact), "operator-owned");
          assert.isTrue(NodeFS.lstatSync(symlinkEntry).isSymbolicLink());
          assert.equal(yield* fs.readFileString(nonEmptyLeaseChild), "keep");
          if (createdFifo) {
            assert.isTrue(NodeFS.lstatSync(fifoEntry).isFIFO());
          }
        } finally {
          if (canTestUnreadable) {
            NodeFS.chmodSync(unreadableRecord, 0o600);
          }
        }
      } finally {
        exclusiveLease.release();
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "saveToFile finishes durable file and directory sync on retry, syncs parent on first directory creation, and keeps ref on non-EINVAL/ENOTSUP sync errors",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      if (platform === "win32") return;
      const { fixture, serverConfig } = yield* acquireSecretFixture("secret-files-durability-");
      const relocatedDir = path.join(fixture.stateDir, "secret-request-files");
      const actualFsp = yield* Effect.promise(() =>
        vi.importActual<typeof NodeFSP>("node:fs/promises"),
      );

      let remainingDirSyncEio = 2;
      let parentDirSynced = false;
      let fileSyncCount = 0;
      let dirSyncSuccessCount = 0;
      using openSpy = vi
        .spyOn(NodeFSP, "open")
        .mockImplementation(async (targetPath, flags, mode) => {
          const handle = await actualFsp.open(targetPath, flags, mode);
          const p = String(targetPath);
          if (p === fixture.stateDir) {
            const origSync = handle.sync.bind(handle);
            handle.sync = async () => {
              await origSync();
              parentDirSynced = true;
            };
            return handle;
          }
          if (p === relocatedDir) {
            const origSync = handle.sync.bind(handle);
            handle.sync = async () => {
              if (remainingDirSyncEio > 0) {
                remainingDirSyncEio -= 1;
                throw Object.assign(new Error("simulated directory sync EIO"), { code: "EIO" });
              }
              await origSync();
              dirSyncSuccessCount += 1;
            };
            return handle;
          }
          if (p.startsWith(`${relocatedDir}${path.sep}`) && !p.endsWith(".partial")) {
            const origSync = handle.sync.bind(handle);
            handle.sync = async () => {
              await origSync();
              fileSyncCount += 1;
            };
            return handle;
          }
          return handle;
        });
      openSpy.mockClear();

      yield* withService(
        ({ service, stored }) =>
          Effect.gen(function* () {
            yield* service.answer({
              threadId,
              turnItemId,
              answer: { type: "save", secret: "durability-probe-secret" },
            });
            const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
            const expectedFile = path.join(relocatedDir, ref.slice("secret-ref:".length));

            // First call: rename succeeds, dir sync fails with EIO -> fails with store_failed, keeps ref.
            const firstErr = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
            assert.equal(firstErr.reason, "store_failed");
            assert.isTrue(
              parentDirSynced,
              "expected stateDir fsync on first creation of delivery dir",
            );
            assert.isTrue(NodeFS.existsSync(expectedFile));
            assert.isTrue(valuesOf(stored).some((v) => v.includes("durability-probe-secret")));

            // Retry while dir sync still fails with EIO -> MUST STILL FAIL and KEEP ref!
            const secondErr = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
            assert.equal(secondErr.reason, "store_failed");
            assert.isTrue(valuesOf(stored).some((v) => v.includes("durability-probe-secret")));
            assert.equal(dirSyncSuccessCount, 0);

            // Next retry after EIO clears -> finishes file sync + dir sync, then removes ref!
            const delivered = singleFile(yield* service.saveToFile({ threadId, turnItemId }));
            assert.equal(delivered, expectedFile);
            assert.isAtLeast(fileSyncCount, 1);
            assert.equal(dirSyncSuccessCount, 1);
            assert.deepEqual(valuesOf(stored), []);
          }),
        { delivery: "file", directory: serverConfig.secretsDir, serverConfig },
      );

      // ENOTSUP on dir sync counts as done, whereas EPERM preserves the ref.
      const { fixture: fixture2, serverConfig: serverConfig2 } = yield* acquireSecretFixture(
        "secret-files-durability-enotsup-",
      );
      const relocatedDir2 = path.join(fixture2.stateDir, "secret-request-files");
      let injectedDirSyncCode: string | null = "EPERM";
      using openSpy2 = vi
        .spyOn(NodeFSP, "open")
        .mockImplementation(async (targetPath, flags, mode) => {
          const handle = await actualFsp.open(targetPath, flags, mode);
          if (String(targetPath) === relocatedDir2 && injectedDirSyncCode !== null) {
            const code = injectedDirSyncCode;
            handle.sync = async () => {
              throw Object.assign(new Error(`simulated ${code}`), { code });
            };
          }
          return handle;
        });
      openSpy2.mockClear();

      yield* withService(
        ({ service, stored }) =>
          Effect.gen(function* () {
            yield* service.answer({
              threadId,
              turnItemId,
              answer: { type: "save", secret: "eperm-then-enotsup" },
            });
            const epermErr = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
            assert.equal(epermErr.reason, "store_failed");
            assert.isTrue(valuesOf(stored).some((v) => v.includes("eperm-then-enotsup")));

            injectedDirSyncCode = "ENOTSUP";
            const ok = singleFile(yield* service.saveToFile({ threadId, turnItemId }));
            assert.isTrue(NodeFS.existsSync(ok));
            assert.deepEqual(valuesOf(stored), []);
          }),
        {
          delivery: "file",
          directory: serverConfig2.secretsDir,
          serverConfig: serverConfig2,
        },
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "verifies managed delivery parent before reuse and expiry removal, and redacts delivery basenames from sweep warnings",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      if (platform === "win32") return;
      const { fixture, serverConfig } = yield* acquireSecretFixture("secret-files-p3-2-");
      const relocatedDir = path.join(fixture.stateDir, "secret-request-files");
      NodeFS.mkdirSync(relocatedDir, { recursive: true, mode: 0o700 });

      // 1. Group-writable managed parent refuses existing delivery reuse and prevents expiry unlinking.
      const expiredName = "f".repeat(32);
      const expiredFile = path.join(relocatedDir, expiredName);
      const expiredSec = (BASE_TEST_TIME_MS - SECRET_FILE_TTL_MS - 10_000) / 1000;
      NodeFS.writeFileSync(expiredFile, "keep-when-parent-unsafe", { mode: 0o600 });
      NodeFS.chmodSync(expiredFile, 0o600);
      NodeFS.utimesSync(expiredFile, expiredSec, expiredSec);
      NodeFS.chmodSync(relocatedDir, 0o777);

      try {
        yield* TestClock.setTime(BASE_TEST_TIME_MS);
        yield* withService(
          ({ service }) =>
            Effect.gen(function* () {
              // Startup sweep must NOT unlink under an unsafe parent.
              assert.isTrue(NodeFS.existsSync(expiredFile));
              // savePasted must refuse when managed parent is unsafe.
              const err = yield* service
                .savePasted({
                  threadId,
                  requestNamespace: "ns",
                  requestKey: "k1",
                  value: "val",
                })
                .pipe(Effect.flip);
              assert.equal(err.reason, "store_failed");
            }),
          { directory: serverConfig.secretsDir, serverConfig },
        );
      } finally {
        NodeFS.chmodSync(relocatedDir, 0o700);
      }

      // 2. Sweep failure logs must report category/code only, never the delivery basename/path.
      const logged: Array<string> = [];
      const captureLogger = Logger.make((options) => {
        logged.push(JSON.stringify({ message: options.message, cause: String(options.cause) }));
      });
      const secretDeliveryName = "1234567890abcdef1234567890abcdef";
      const actualFsp = yield* Effect.promise(() =>
        vi.importActual<typeof NodeFSP>("node:fs/promises"),
      );
      using readdirSpy = vi.spyOn(NodeFSP, "readdir").mockImplementation((async (
        targetPath: NodeFS.PathLike,
        options?: unknown,
      ) => {
        if (String(targetPath) === relocatedDir) {
          throw Object.assign(
            new Error(
              `EACCES: permission denied, scandir '${path.join(relocatedDir, secretDeliveryName)}'`,
            ),
            { code: "EACCES", path: path.join(relocatedDir, secretDeliveryName) },
          );
        }
        return actualFsp.readdir(targetPath, options as never);
      }) as typeof NodeFSP.readdir);
      readdirSpy.mockClear();

      yield* withService(() => Effect.void, {
        directory: serverConfig.secretsDir,
        serverConfig,
      }).pipe(Effect.provide(Logger.layer([captureLogger])));

      assert.isAtLeast(logged.length, 1);
      for (const line of logged) {
        assert.notInclude(line, secretDeliveryName);
        assert.notInclude(line, relocatedDir);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "keeps a converted saved ref and preserves its tampered record when the expiry sweep cannot authenticate it",
  () =>
    Effect.gen(function* () {
      const { fixture, serverConfig } = yield* acquireSecretFixture("t3-ref-conversion-");
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      yield* TestClock.setTime(BASE_TEST_TIME_MS);
      const ref = yield* Effect.scoped(
        Effect.gen(function* () {
          const diskStore = yield* ServerSecretStore.make;
          return yield* withService(
            ({ service }) =>
              Effect.gen(function* () {
                yield* service.answer({
                  threadId,
                  turnItemId,
                  answer: { type: "save", secret: "fixture-value" },
                });
                return Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
              }),
            { serverConfig, diskStore },
          );
        }).pipe(Effect.provideService(ServerConfig.ServerConfig, serverConfig)),
      );
      yield* Effect.promise(async () => {
        const lease = acquireLayoutLock(fixture.stateDir, { mode: "exclusive", busyTimeoutMs: 0 });
        try {
          await runFixtureTransition({ ...fixture, command: "upgrade", lease });
        } finally {
          lease.release();
        }
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const diskStore = yield* ServerSecretStore.make;
          yield* withService(
            ({ service }) =>
              Effect.gen(function* () {
                assert.equal(
                  Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId })),
                  ref,
                );
              }),
            { serverConfig, diskStore },
          );
        }).pipe(Effect.provideService(ServerConfig.ServerConfig, serverConfig)),
      );

      const saved = path.join(
        fixture.stateDir,
        "secrets-v2",
        `secret-request-${ref.slice("secret-ref:".length)}.bin`,
      );
      const changed = yield* fs.readFile(saved);
      changed[changed.length - 1]! ^= 1;
      yield* fs.writeFile(saved, changed, { mode: 0o600 });
      yield* TestClock.setTime(BASE_TEST_TIME_MS + 2 * 24 * 60 * 60 * 1000);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const diskStore = yield* ServerSecretStore.make;
          yield* withService(
            ({ service }) =>
              Effect.gen(function* () {
                const error = yield* Effect.flip(service.savedRef({ threadId, turnItemId }));
                assert.equal(error.reason, "read_failed");
                assert.isTrue(yield* fs.exists(saved));
              }),
            { serverConfig, diskStore },
          );
        }).pipe(Effect.provideService(ServerConfig.ServerConfig, serverConfig)),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
