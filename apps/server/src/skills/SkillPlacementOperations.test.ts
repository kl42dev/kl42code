import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts";
import {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import * as Ops from "@t3tools/contracts/skillOperations";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Executor from "./SkillOperationExecutor.ts";
import * as Journal from "./SkillOperationJournal.ts";
import * as Operations from "./SkillPlacementOperations.ts";
import * as Placements from "./SkillPlacements.ts";
import { toSkillHistoryResult } from "./skillOperationHistory.ts";
import { makeSetupHarness } from "./skillSetup.fixture.ts";
import * as Setup from "./skillSetup.ts";

const environmentId = EnvironmentId.make("placement-facade");
const opId = Ops.SkillOperationId.make("1".repeat(32));
const scopes = ["filesystem:read", "orchestration:read", "filesystem:write"] as const;
const env = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
  getEnvironmentId: Effect.succeed(environmentId),
});
const auth = SessionStore.layer.pipe(
  Layer.provide(Layer.merge(env, ServerSecretStore.layer)),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "skill-placement-facade-" })),
);
const entry = {
  opId,
  operationClass: "filesystem",
  action: { kind: "setup" },
  direction: "forward",
  status: "applied",
  createdAt: 1,
  finishedAt: 2,
  targetIdentity: null,
  targets: [],
} as const;
const bindingFor = Effect.fn("test.placementBinding")(function* () {
  const sessions = yield* SessionStore.SessionStore;
  const { token: _token, ...session } = yield* sessions.issue({ subject: "ordinary", scopes });
  return { ...session, subject: "ordinary" };
});
type AuthStore = SessionStore.SessionStore["Service"];
const fixture = (options: {
  readonly journal?: Partial<Journal.SkillOperationJournal["Service"]>;
  readonly setup?: Partial<Setup.SkillSetup["Service"]>;
  readonly placements?: Partial<Placements.SkillPlacements["Service"]>;
  readonly executor?: Partial<Executor.SkillOperationExecutor["Service"]>;
  readonly wrapProof?: (
    prove: AuthStore["proveLiveRpcSession"],
  ) => AuthStore["proveLiveRpcSession"];
}) =>
  Operations.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        options.wrapProof === undefined
          ? auth
          : Layer.effect(
              SessionStore.SessionStore,
              Effect.map(SessionStore.SessionStore, (store) => ({
                ...store,
                proveLiveRpcSession: options.wrapProof!(store.proveLiveRpcSession),
              })),
            ).pipe(Layer.provide(auth)),
        env,
        Layer.mock(Setup.SkillSetup)(options.setup ?? {}),
        Layer.mock(Placements.SkillPlacements)(options.placements ?? {}),
        Layer.mock(Journal.SkillOperationJournal)(options.journal ?? {}),
        Layer.mock(Executor.SkillOperationExecutor)({
          isAdmissionOpen: () => false,
          ...options.executor,
        }),
      ),
    ),
    Layer.provideMerge(Sqlite.layerMemory),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("SkillPlacementOperations", (it) => {
  it.effect.each(["success", "typed", "defect", "forwarded"] as const)(
    "sanitizes the %s exit after the final exact proof",
    (mode) =>
      Effect.gen(function* () {
        for (const proof of ["live", "revoked", "unreadable"] as const) {
          const entered = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          let checks = 0;
          const deps = fixture({
            wrapProof: (check) => (binding) =>
              Effect.suspend(() => {
                if (++checks !== 2) return check(binding);
                return Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(resume)),
                  Effect.andThen(
                    proof === "unreadable" ? Effect.die("private proof sentinel") : check(binding),
                  ),
                );
              }),
            journal: {
              listHistoryPage: () =>
                mode === "defect"
                  ? Effect.die("private result sentinel")
                  : mode === "forwarded"
                    ? Effect.failCause(Cause.interrupt(123))
                    : Effect.succeed([entry]),
            },
          });
          yield* Effect.gen(function* () {
            const operations = yield* Operations.SkillPlacementOperations;
            const sessions = yield* SessionStore.SessionStore;
            const binding = yield* bindingFor();
            const call = operations.listOperations(
              binding,
              mode === "typed"
                ? {
                    limit: 1,
                    cursor: "invalid" as NonNullable<
                      Extract<Ops.SkillListOperationsInput, { limit: number }>["cursor"]
                    >,
                  }
                : { limit: 1 },
            );
            const request = yield* Effect.forkScoped(Effect.result(call));
            yield* Deferred.await(entered);
            if (proof === "revoked") yield* sessions.revoke(binding.sessionId);
            yield* Deferred.succeed(resume, undefined);
            const result = yield* Fiber.join(request);
            if (proof === "live" && mode === "success") {
              assert.deepStrictEqual(result._tag === "Success" && result.success.operations, [
                entry,
              ]);
            } else {
              assert.strictEqual(result._tag, "Failure");
              if (result._tag === "Failure") {
                assert.strictEqual(
                  result.failure.reason,
                  proof !== "live"
                    ? "stale-grant"
                    : mode === "typed"
                      ? "cursor-invalid"
                      : "storage-error",
                );
                assert.isUndefined(result.failure.opId);
                assert.isUndefined(result.failure.correctiveAction);
                assert.notInclude(JSON.stringify(result.failure), "sentinel");
              }
            }
          }).pipe(Effect.provide(deps));
        }
      }),
  );

  it.effect.each(["work", "proof"] as const)(
    "preserves an actual requester cancellation during %s",
    (cut) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        let checks = 0;
        const wait = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
        const deps = fixture({
          wrapProof: (check) => (binding) =>
            Effect.suspend(() => (++checks === 2 && cut === "proof" ? wait : check(binding))),
          journal: { listHistoryPage: () => (cut === "work" ? wait : Effect.succeed([entry])) },
        });
        yield* Effect.gen(function* () {
          const operations = yield* Operations.SkillPlacementOperations;
          const binding = yield* bindingFor();
          const caller = yield* Effect.forkScoped(operations.listOperations(binding, { limit: 1 }));
          yield* Deferred.await(entered);
          yield* Fiber.interrupt(caller);
          const exit = yield* Fiber.await(caller);
          assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
          assert.strictEqual(checks, cut === "work" ? 1 : 2);
        }).pipe(Effect.provide(deps));
      }),
  );

  it.effect(
    "lists cold History with a destination cursor and refuses an invalid cursor before a read",
    () =>
      Effect.gen(function* () {
        let reads = 0;
        const older = { ...entry, opId: Ops.SkillOperationId.make("2".repeat(32)), finishedAt: 1 };
        yield* Effect.gen(function* () {
          const operations = yield* Operations.SkillPlacementOperations;
          const binding = yield* bindingFor();
          const first = yield* operations.listOperations(binding, { limit: 1 });
          const cursor = first.nextCursor ?? assert.fail("Expected cursor");
          assert.deepStrictEqual(first, toSkillHistoryResult(environmentId, [entry, older], 1));
          assert.deepStrictEqual(
            (yield* operations.listOperations(binding, { limit: 1, cursor })).operations,
            [older],
          );
          assert.strictEqual(
            (yield* Effect.flip(
              operations.listOperations(binding, {
                limit: 1,
                cursor: (cursor + "x") as typeof cursor,
              }),
            )).reason,
            "cursor-invalid",
          );
          assert.strictEqual(reads, 2);
        }).pipe(
          Effect.provide(
            fixture({
              journal: {
                listHistoryPage: ({ before }) =>
                  Effect.sync(() => {
                    reads++;
                    if (before) assert.deepStrictEqual(before, { time: 2, opId });
                    return before ? [older] : [entry, older];
                  }),
              },
            }),
          ),
        );
      }),
  );

  it.effect(
    "checks Link before admission and maps a Copy Update budget refusal with its action",
    () =>
      Effect.gen(function* () {
        let open = false;
        const ref = {
          packageId: LibraryPackageId.make("package"),
          revisionId: LibraryRevisionId.make("sha256:" + "a".repeat(64)),
          componentId: LibraryComponentId.make("component"),
        };
        const placementId = Ops.SkillPlacementId.make("3".repeat(32));
        yield* Effect.gen(function* () {
          const operations = yield* Operations.SkillPlacementOperations;
          const binding = yield* bindingFor();
          assert.deepStrictEqual(
            yield* operations.previewOperation(binding, {
              action: { kind: "unlink", placementId },
            }),
            {
              kind: "refused",
              action: { kind: "unlink" },
              direction: "forward",
              targets: [],
              reason: "link-unavailable",
            },
          );
          open = true;
          assert.deepStrictEqual(
            yield* operations.previewOperation(binding, {
              action: {
                kind: "update",
                mode: "copy",
                placementId,
                source: ref,
                overwriteEdited: false,
              },
            }),
            {
              kind: "refused",
              action: { kind: "update", mode: "copy" },
              direction: "forward",
              targets: [],
              reason: "preview-too-large",
            },
          );
        }).pipe(
          Effect.provide(
            fixture({
              executor: { isAdmissionOpen: () => open },
              placements: {
                previewCopyUpdate: (input) =>
                  Effect.sync(() => {
                    assert.deepStrictEqual(input.ref, ref);
                    return { status: "refused", reason: "preview-too-large" } as const;
                  }),
              },
            }),
          ),
        );
      }),
  );

  it.effect("refuses a usable Setup Preview when Stop closes admission before insertion", () =>
    Effect.gen(function* () {
      const h = yield* makeSetupHarness();
      const entered = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const operations = yield* Operations.SkillPlacementOperations;
        const binding = yield* bindingFor();
        const caller = yield* Effect.forkScoped(
          operations.previewOperation(binding, {
            action: { kind: "setup", destination: { kind: "environment" } },
          }),
        );
        yield* Deferred.await(entered);
        yield* h.executor.stop();
        yield* Deferred.succeed(resume, undefined);
        assert.deepStrictEqual(yield* Fiber.join(caller), {
          kind: "refused",
          action: { kind: "setup" },
          direction: "forward",
          reason: "placement-unavailable",
          targets: [],
        });
      }).pipe(
        Effect.provide(
          fixture({
            executor: h.executor,
            setup: {
              previewSetup: (input) =>
                Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(resume)),
                  Effect.andThen(h.setup.previewSetup(input)),
                ),
            },
          }),
        ),
      );
    }),
  );
});
