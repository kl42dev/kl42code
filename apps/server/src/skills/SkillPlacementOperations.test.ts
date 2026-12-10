// @effect-diagnostics-next-line nodeBuiltinImport:off -- Derive retained test receipt keys.
import * as NodeCrypto from "node:crypto";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import * as Ops from "@t3tools/contracts/skillOperations";
import { assert, it, vi } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type { Connection } from "effect/sql/SqlConnection";
import * as TestClock from "effect/testing/TestClock";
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
import { makeSetupHarness, PRIMARY_PROJECT_ID, type SetupHarness } from "./skillSetup.fixture.ts";
import * as Setup from "./skillSetup.ts";
import { placementPreview } from "./skillPlacementPreview.ts";

const environmentId = EnvironmentId.make("placement-facade");
const opId = Ops.SkillOperationId.make("1".repeat(32));
const linkSource = {
  packageId: LibraryPackageId.make("package"),
  revisionId: LibraryRevisionId.make("sha256:" + "a".repeat(64)),
  componentId: LibraryComponentId.make("component"),
};
const linkPlacementId = Ops.SkillPlacementId.make("3".repeat(32));
const checkoutRelink = {
  kind: "relink",
  placementId: linkPlacementId,
  checkout: {
    kind: "checkout",
    projectId: PRIMARY_PROJECT_ID,
    threadId: ThreadId.make("checkout"),
  },
} as const;
const linkCases = [
  [
    {
      kind: "install-link",
      source: linkSource,
      leaf: "demo",
      destination: { kind: "environment" },
    },
    "install-link",
    { kind: "unlink" },
  ],
  [
    { kind: "update", mode: "link", placementId: linkPlacementId, source: linkSource },
    "update-link",
    { kind: "update", mode: "link" },
  ],
  [{ kind: "unlink", placementId: linkPlacementId }, "unlink", { kind: "relink" }],
  [{ kind: "relink", placementId: linkPlacementId }, "relink", { kind: "unlink" }],
  [{ kind: "forget", placementId: linkPlacementId }, "forget", { kind: "forget" }],
] as const satisfies readonly (readonly [
  Ops.SkillPlacementAction,
  string,
  Ops.SkillOperationPreviewResult["action"],
])[];
const linkRefusal = {
  status: "refused",
  reason: "target-conflict",
  correctiveAction: "Unlink first",
} as const;
const scopes = ["filesystem:read", "orchestration:read", "filesystem:write"] as const;
const env = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
  getEnvironmentId: Effect.succeed(environmentId),
});
const auth = SessionStore.layer.pipe(
  Layer.provide(Layer.merge(env, ServerSecretStore.layer)),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "skill-placement-facade-" })),
);
const wireTarget = Ops.SkillOperationTargetIdentity.make("skill:v1:" + "a".repeat(64));
const entry = {
  opId,
  operationClass: "filesystem",
  action: { kind: "setup" },
  direction: "forward",
  status: "applied",
  createdAt: 1,
  finishedAt: 2,
  targetIdentity: wireTarget,
  targets: [{ targetIdentity: wireTarget, status: "applied" }],
} as const;
const bindingFor = Effect.fn("test.placementBinding")(function* (ttl?: Duration.Duration) {
  const sessions = yield* SessionStore.SessionStore;
  const { token: _token, ...session } = yield* sessions.issue({
    subject: "ordinary",
    scopes,
    ...(ttl === undefined ? {} : { ttl }),
  });
  return { ...session, subject: "ordinary" };
});
type AuthStore = SessionStore.SessionStore["Service"];
const fixture = (options: {
  readonly sql?: SqlClient.SqlClient;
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
    Layer.provideMerge(
      options.sql === undefined
        ? Sqlite.layerMemory
        : Layer.succeed(SqlClient.SqlClient, options.sql),
    ),
  );

const linkProbe = (
  input: Parameters<Executor.SkillOperationExecutor["Service"]["probeApply"]>[0],
  action: string,
) =>
  Effect.succeed({
    ...input.session,
    environmentId: input.environmentId,
    operationClass: "filesystem" as const,
    action,
    evidence: { version: "link", targetIdentity: wireTarget },
    reviewId: input.reviewId,
    issuedAt: 0,
    expiresAt: 1,
    sourceGenerationId: null,
    claimedByRequestId: null,
  });

const platformServices = Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer);

it.layer(platformServices)("SkillPlacementOperations", (it) => {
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
        const older = {
          ...entry,
          opId: Ops.SkillOperationId.make("2".repeat(32)),
          finishedAt: 1,
        };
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

  it.effect.each(linkCases)(
    "routes Link preview for %j and preserves corrective action",
    ([action]) =>
      Effect.gen(function* () {
        const operations = yield* Operations.SkillPlacementOperations;
        const preview = yield* operations.previewOperation(yield* bindingFor(), { action });
        assert.deepStrictEqual(preview, {
          kind: "refused",
          action:
            action.kind === "update" ? { kind: "update", mode: "link" } : { kind: action.kind },
          direction: "forward",
          targets: [],
          reason: linkRefusal.reason,
          correctiveAction: linkRefusal.correctiveAction,
        });
      }).pipe(
        Effect.provide(
          fixture({
            executor: { isAdmissionOpen: () => true },
            placements: {
              previewLink: (input) =>
                Effect.sync(() => {
                  assert.deepStrictEqual(input.action, action);
                  return linkRefusal;
                }),
            },
          }),
        ),
      ),
  );

  it.effect.each(linkCases)(
    "routes Undo preview for %j and refuses Link repair",
    ([action, owner, inverse]) =>
      Effect.gen(function* () {
        const h = yield* makeSetupHarness();
        const session = yield* bindingFor().pipe(Effect.provide(fixture({ sql: h.sql })));
        const identity = { dev: "1", ino: "2" };
        const { operation } = yield* h.journal.reserve({
          issuerSessionId: session.sessionId,
          requestId: Ops.SkillOperationRequestId.make(owner),
          kind: action.kind,
          targetIdentity: wireTarget,
          preconditionDigest: "a".repeat(64),
          plan: {
            executorVersion: 1,
            reviewIdDigest: "sha256:" + "a".repeat(64),
            operationClass: "filesystem",
            direction: "forward",
            action: owner,
            plan: {
              version: 1,
              mode: "link",
              action: owner,
              placementId: linkPlacementId,
              expectedRowVersion: 1,
              leaf: "demo",
              witness: {
                version: 1,
                requested: { kind: "environment" },
                scope: "environment",
                projectId: null,
                checkoutKey: null,
                workspaceRoot: null,
                rootKind: ".agents/skills",
                boundaryPath: "/environment",
                boundaryIdentity: identity,
                parentIdentities: [identity, identity],
                git: { kind: "none", reason: "environment" },
              },
              before: { kind: "absent" },
              plannedLiteral: "/materialized/demo",
              revision: { ...linkSource, treeDigest: linkSource.revisionId },
            },
          },
          steps: [{ preimage: "before", postimage: "after", undo: null }],
        });
        yield* h.journal.markStepDone(operation.opId, 0);
        yield* h.journal.finish(operation.opId, "applied");
        yield* Effect.gen(function* () {
          const operations = yield* Operations.SkillPlacementOperations;
          const input = { opId: operation.opId, operationClass: "filesystem" } as const;
          assert.deepStrictEqual(
            yield* operations.previewUndo(session, { ...input, purpose: "undo" }),
            {
              kind: "refused",
              action: inverse,
              direction: "undo",
              targets: [],
              reason: linkRefusal.reason,
              correctiveAction: linkRefusal.correctiveAction,
            },
          );
          const repair = yield* Effect.flip(
            operations.previewUndo(session, {
              ...input,
              purpose: "repair",
              disposition: "acknowledge",
            }),
          );
          assert.strictEqual(repair.reason, "undo-unavailable");
        }).pipe(
          Effect.provide(
            fixture({
              sql: h.sql,
              journal: h.journal,
              executor: h.executor,
              placements: {
                previewLinkUndo: (input) =>
                  Effect.sync(() => {
                    assert.strictEqual(input.opId, operation.opId);
                    return linkRefusal;
                  }),
              },
            }),
          ),
        );
      }),
  );

  it.effect("routes an undecodable Link update row to Link Undo and refuses Link repair", () =>
    Effect.gen(function* () {
      const h = yield* makeSetupHarness();
      const session = yield* bindingFor().pipe(Effect.provide(fixture({ sql: h.sql })));
      const { operation } = yield* h.journal.reserve({
        issuerSessionId: session.sessionId,
        requestId: Ops.SkillOperationRequestId.make("undecodable-update-link"),
        kind: "update",
        targetIdentity: wireTarget,
        preconditionDigest: "a".repeat(64),
        plan: {
          executorVersion: 1,
          reviewIdDigest: "sha256:" + "a".repeat(64),
          operationClass: "filesystem",
          direction: "forward",
          action: "update-link",
          plan: { version: 99, mode: "link" },
        },
        steps: [{ preimage: "before", postimage: "after", undo: null }],
      });
      yield* h.journal.markStepDone(operation.opId, 0);
      yield* h.journal.finish(operation.opId, "applied");
      yield* Effect.gen(function* () {
        const operations = yield* Operations.SkillPlacementOperations;
        const input = { opId: operation.opId, operationClass: "filesystem" } as const;
        assert.deepStrictEqual(
          yield* operations.previewUndo(session, { ...input, purpose: "undo" }),
          {
            kind: "refused",
            action: { kind: "update", mode: "link" },
            direction: "undo",
            targets: [],
            reason: linkRefusal.reason,
            correctiveAction: linkRefusal.correctiveAction,
          },
        );
        const repair = yield* Effect.flip(
          operations.previewUndo(session, {
            ...input,
            purpose: "repair",
            disposition: "acknowledge",
          }),
        );
        assert.strictEqual(repair.reason, "undo-unavailable");
      }).pipe(
        Effect.provide(
          fixture({
            sql: h.sql,
            journal: h.journal,
            executor: h.executor,
            placements: {
              previewLinkUndo: (input) =>
                Effect.sync(() => {
                  assert.strictEqual(input.opId, operation.opId);
                  return linkRefusal;
                }),
            },
          }),
        ),
      );
    }),
  );

  it.effect("previews checkout Relink and maps a Copy Update budget refusal with its action", () =>
    Effect.gen(function* () {
      const wirePreview = placementPreview({
        action: { kind: "relink" },
        direction: "forward",
        targets: [
          {
            targetIdentity: wireTarget,
            label: "demo",
            path: "/checkout/.agents/skills/demo",
            before: { entryKind: "absent", treeFingerprint: null },
            after: { entryKind: "link", treeFingerprint: null, revisionId: linkSource.revisionId },
            gitEffect: "protected-link",
            inverse: { available: true },
          },
        ],
      })({ reviewId: Ops.SkillOperationReviewId.make("4".repeat(32)), expiresAt: 1 });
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
          yield* operations.previewOperation(binding, { action: checkoutRelink }),
          wirePreview,
        );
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
            executor: { isAdmissionOpen: () => true },
            placements: {
              previewLink: (input) =>
                Effect.sync(() => {
                  assert.deepStrictEqual(input.action, checkoutRelink);
                  return { status: "ready", reviewId: wirePreview.reviewId, wirePreview } as const;
                }),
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
      const stepEntered = yield* Deferred.make<void>();
      const stepResume = yield* Deferred.make<void>();
      const h = yield* makeSetupHarness({
        wrapWorker: (worker) => ({
          ...worker,
          createSetupParent: (...args) =>
            Deferred.succeed(stepEntered, undefined).pipe(
              Effect.andThen(Deferred.await(stepResume)),
              Effect.andThen(worker.createSetupParent(...args)),
            ),
        }),
      });
      yield* Effect.addFinalizer(() => Deferred.succeed(stepResume, undefined));
      yield* h.upsertProject(PRIMARY_PROJECT_ID, h.repository);
      const entered = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const operations = yield* Operations.SkillPlacementOperations;
        const binding = yield* bindingFor();
        const session = { ...binding, authority: "ordinary" as const };
        const before = yield* h.setup.previewSetup({
          session,
          environmentId,
          destination: { kind: "registered", projectId: PRIMARY_PROJECT_ID },
          includeClaudeAlias: false,
        });
        if (before.status !== "ready") return assert.fail("Expected a registered Setup preview");
        const owner = yield* Effect.forkScoped(
          h.setup
            .applySetup({
              session,
              environmentId,
              reviewId: before.reviewId,
              requestId: Ops.SkillOperationRequestId.make("stop-drain"),
            })
            .pipe(Effect.ensuring(Deferred.succeed(stepEntered, undefined))),
        );
        yield* Deferred.await(stepEntered);
        const caller = yield* Effect.forkScoped(
          operations.previewOperation(binding, {
            action: { kind: "setup", destination: { kind: "environment" } },
          }),
        );
        yield* Deferred.await(entered);
        const stop = yield* Effect.forkScoped(h.executor.stop(), { startImmediately: true });
        assert.isFalse(h.executor.isAdmissionOpen());
        assert.isUndefined(stop.pollUnsafe());
        yield* Deferred.succeed(resume, undefined);
        assert.deepStrictEqual(yield* Fiber.join(caller), {
          kind: "refused",
          action: { kind: "setup" },
          direction: "forward",
          reason: "placement-unavailable",
          targets: [],
        });
        yield* Deferred.succeed(stepResume, undefined);
        yield* Fiber.join(owner);
        yield* Fiber.join(stop);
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

const freshInput = Effect.fn("test.freshPlacementInput")(function* (
  operations: Operations.SkillPlacementOperations["Service"],
  binding: Effect.Success<ReturnType<typeof bindingFor>>,
) {
  const preview = yield* operations.previewOperation(binding, {
    action: { kind: "setup", destination: { kind: "environment" } },
  });
  if (preview.kind !== "ready") return assert.fail("Expected a ready Setup review");
  return {
    reviewId: preview.reviewId,
    operationClass: "filesystem",
    requestId: Ops.SkillOperationRequestId.make("facade-apply"),
  } as const;
});

it.layer(platformServices)("SkillPlacementOperations writes", (it) => {
  it.effect.each(linkCases)("dispatches forward and inverse apply for %j", ([, owner]) =>
    Effect.gen(function* () {
      const operations = yield* Operations.SkillPlacementOperations;
      const binding = yield* bindingFor();
      const input = {
        operationClass: "filesystem",
        reviewId: Ops.SkillOperationReviewId.make("4".repeat(32)),
        requestId: Ops.SkillOperationRequestId.make(owner),
      } as const;
      const forward = yield* Effect.flip(operations.applyOperation(binding, input));
      assert.strictEqual(forward.reason, "target-conflict");
      const undo = yield* Effect.flip(operations.applyUndo(binding, input));
      assert.strictEqual(undo.reason, "undo-unavailable");
    }).pipe(
      Effect.provide(
        fixture({
          executor: {
            probeApply: (input) =>
              linkProbe(input, input.direction === "forward" ? owner : `undo-${owner}`),
          },
          placements: {
            applyLink: () =>
              Effect.fail(new Executor.SkillOperationExecutorError({ reason: "target-conflict" })),
            applyLinkUndo: () =>
              Effect.fail(new Executor.SkillOperationExecutorError({ reason: "undo-unavailable" })),
          },
        }),
      ),
    ),
  );

  it.effect.each([
    { route: "team", reason: "team-host" },
    { route: "mcp", reason: "route-forbidden" },
    { route: "peer", reason: "route-forbidden" },
    { route: "read-only", reason: "scope-required" },
  ] as const)(
    "checks Link preview and apply permissions on the $route route",
    ({ route, reason }) =>
      Effect.gen(function* () {
        const operations = yield* Operations.SkillPlacementOperations;
        const binding = yield* bindingFor();
        const input = {
          operationClass: "filesystem",
          reviewId: Ops.SkillOperationReviewId.make("4".repeat(32)),
          requestId: Ops.SkillOperationRequestId.make("denied-link"),
        } as const;
        const preview = operations.previewOperation(binding, { action: checkoutRelink });
        if (route === "read-only") {
          assert.include(yield* preview, { kind: "refused", reason: linkRefusal.reason });
        } else {
          assert.strictEqual((yield* Effect.flip(preview)).reason, reason);
        }
        assert.strictEqual(
          (yield* Effect.flip(operations.applyOperation(binding, input))).reason,
          reason,
        );
        assert.strictEqual(
          (yield* Effect.flip(operations.applyUndo(binding, input))).reason,
          reason,
        );
      }).pipe(
        Effect.provide(
          fixture({
            wrapProof: (check) => (binding) =>
              check(binding).pipe(
                Effect.map((proof) => ({
                  ...proof,
                  subject: route === "mcp" ? "mcp-client" : proof.subject,
                  // Exercise the runtime guard if peer authority ever reaches this facade.
                  authority:
                    route === "team"
                      ? "viewer"
                      : route === "peer"
                        ? ("peer-link" as typeof proof.authority)
                        : proof.authority,
                  scopes: route === "read-only" ? scopes.slice(0, 2) : proof.scopes,
                })),
              ),
            executor: {
              isAdmissionOpen: () => true,
              probeApply: () => assert.fail("Denied Link Apply reached owner selection"),
            },
            placements: {
              previewLink: () =>
                route === "read-only"
                  ? Effect.succeed(linkRefusal)
                  : assert.fail("Denied Link Preview reached its owner"),
            },
          }),
        ),
      ),
  );

  it.effect.each(["typed", "defect", "mixed", "interrupt"] as const)(
    "sanitizes the %s exit from checkout Relink Apply and Undo",
    (mode) =>
      Effect.gen(function* () {
        const typed = new Executor.SkillOperationExecutorError({
          reason: "target-conflict",
          opId,
          guidance: "é".repeat(4096),
        });
        const defect = "private Link owner sentinel";
        const outcome =
          mode === "typed"
            ? Effect.fail(typed)
            : mode === "defect"
              ? Effect.die(defect)
              : mode === "mixed"
                ? Effect.failCause(Cause.combine(Cause.fail(typed), Cause.die(defect)))
                : Effect.failCause(Cause.interrupt(123));
        yield* Effect.gen(function* () {
          const operations = yield* Operations.SkillPlacementOperations;
          const binding = yield* bindingFor();
          const input = {
            operationClass: "filesystem",
            reviewId: Ops.SkillOperationReviewId.make("4".repeat(32)),
            requestId: Ops.SkillOperationRequestId.make("sanitize-link"),
          } as const;
          for (const apply of [operations.applyOperation, operations.applyUndo]) {
            const error = yield* Effect.flip(apply(binding, input));
            assert.strictEqual(
              error.reason,
              mode === "typed" ? "target-conflict" : "storage-error",
            );
            assert.strictEqual(error.opId, mode === "typed" ? opId : undefined);
            assert.isUndefined(error.correctiveAction);
            assert.notInclude(JSON.stringify(error), defect);
          }
        }).pipe(
          Effect.provide(
            fixture({
              executor: {
                probeApply: (input) =>
                  linkProbe(input, input.direction === "forward" ? "relink" : "undo-relink"),
              },
              placements: { applyLink: () => outcome, applyLinkUndo: () => outcome },
            }),
          ),
        );
      }),
  );

  it.effect.each(["live", "revoked"] as const)(
    "delivers a typed bound receipt ID only after final proof (%s)",
    (state) =>
      Effect.gen(function* () {
        const sealed = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const operations = yield* Operations.SkillPlacementOperations;
          const sessions = yield* SessionStore.SessionStore;
          const binding = yield* bindingFor();
          const caller = yield* Effect.forkScoped(
            Effect.flip(
              operations.applyOperation(binding, {
                operationClass: "filesystem",
                requestId: Ops.SkillOperationRequestId.make("bound-receipt"),
                reviewId: Ops.SkillOperationReviewId.make("4".repeat(32)),
              }),
            ),
          );
          yield* Deferred.await(sealed);
          if (state === "revoked") yield* sessions.revoke(binding.sessionId);
          yield* Deferred.succeed(resume, undefined);
          const error = yield* Fiber.join(caller);
          assert.strictEqual(error.reason, state === "live" ? "repair-required" : "stale-grant");
          assert.strictEqual(error.opId, state === "live" ? opId : undefined);
          assert.isUndefined(error.correctiveAction);
        }).pipe(
          Effect.provide(
            fixture({
              executor: {
                probeApply: () =>
                  Deferred.succeed(sealed, undefined).pipe(
                    Effect.andThen(Deferred.await(resume)),
                    Effect.andThen(
                      Effect.fail(
                        new Executor.SkillOperationExecutorError({
                          reason: "repair-required",
                          opId,
                          guidance: "é".repeat(4096),
                        }),
                      ),
                    ),
                  ),
              },
            }),
          ),
        );
      }),
  );

  it.effect(
    "refuses a contradictory persisted class before an inverse owner or Setup repair shortcut (R-99y)",
    () =>
      Effect.gen(function* () {
        const h = yield* makeSetupHarness();
        let savedClass: Ops.SkillOperationClass = "filesystem";
        let ownerCalls = 0;
        const journal = {
          ...h.journal,
          findById: (...args: Parameters<typeof h.journal.findById>) =>
            h.journal.findById(...args).pipe(
              Effect.map((row) =>
                !row?.details
                  ? row
                  : {
                      ...row,
                      details: {
                        ...row.details,
                        planJson: JSON.stringify({
                          ...JSON.parse(row.details.planJson),
                          operationClass: savedClass,
                        }),
                      },
                    },
              ),
            ),
        };
        const setup = {
          ...h.setup,
          previewUndoSetup: () =>
            Effect.sync(() => {
              ownerCalls++;
              return { status: "refused", reason: "already-undone" } as const;
            }),
        };
        yield* Effect.gen(function* () {
          const operations = yield* Operations.SkillPlacementOperations;
          const binding = yield* bindingFor();
          const accepted = yield* operations.applyOperation(
            binding,
            yield* freshInput(operations, binding),
          );
          const request = {
            opId: accepted.opId,
            operationClass: "filesystem",
            purpose: "undo",
          } as const;
          const control = yield* operations.previewUndo(binding, request);
          assert.strictEqual(control.kind, "refused");
          assert.strictEqual(ownerCalls, 1);
          savedClass = "library";
          for (const candidate of [
            request,
            { ...request, purpose: "repair", disposition: "acknowledge" },
          ] as const) {
            const mismatch = yield* Effect.result(operations.previewUndo(binding, candidate));
            assert.strictEqual(
              mismatch._tag === "Failure" && mismatch.failure.reason,
              "review-invalid",
            );
          }
          assert.strictEqual(ownerCalls, 1);
        }).pipe(Effect.provide(fixture({ sql: h.sql, journal, executor: h.executor, setup })));
      }),
  );

  it.effect("selects the Setup Undo owner from strict metadata and replays its receipt", () =>
    Effect.gen(function* () {
      const h = yield* makeSetupHarness();
      yield* Effect.gen(function* () {
        const operations = yield* Operations.SkillPlacementOperations;
        const binding = yield* bindingFor();
        const input = yield* freshInput(operations, binding);
        const forward = yield* operations.applyOperation(binding, input);
        assert.strictEqual(forward.status, "applied");
        const preview = yield* operations.previewUndo(binding, {
          opId: forward.opId,
          operationClass: "filesystem",
          purpose: "undo",
        });
        if (preview.kind !== "ready") return assert.fail("Expected a ready Setup Undo review");
        assert.deepStrictEqual(preview.action, { kind: "setup" });
        assert.strictEqual(preview.direction, "undo");
        const undo = {
          operationClass: "filesystem",
          reviewId: preview.reviewId,
          requestId: Ops.SkillOperationRequestId.make("setup-undo"),
        } as const;
        const result = yield* operations.applyUndo(binding, undo);
        assert.strictEqual(result.status, "applied");
        yield* h.reviews.release(binding.sessionId);
        assert.deepStrictEqual(yield* operations.applyUndo(binding, undo), {
          ...result,
          receipt: "existing",
        });
      }).pipe(
        Effect.provide(
          fixture({ sql: h.sql, journal: h.journal, executor: h.executor, setup: h.setup }),
        ),
      );
    }),
  );
  it.effect.each([
    "scope-first",
    "writer-first",
    "expiry-before-writer",
    "expiry-after-writer",
  ] as const)(
    "rechecks the exact session on the reservation writer and before delivery (%s)",
    (cut) =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const updated = yield* Deferred.make<void>();
        const beforeWriter = cut === "scope-first" || cut === "expiry-before-writer";
        let guards = 0;
        let mutations = 0;
        const events: Array<{ kind: "grant" | "insert"; connection: Connection; guard: number }> =
          [];
        const restorers = new Map<Connection, () => void>();
        const observe = (connection: Connection) => {
          if (restorers.has(connection)) return;
          const execute = connection.execute.bind(connection);
          const observer = vi
            .spyOn(connection, "execute")
            .mockImplementation((statement, params, transform) => {
              if (/SELECT\s+1\s+FROM\s+auth_sessions/iu.test(statement))
                events.push({ kind: "grant", connection, guard: guards });
              if (/INSERT\s+INTO\s+skill_operations\s*\(/iu.test(statement))
                events.push({ kind: "insert", connection, guard: guards });
              return execute(statement, params, transform);
            });
          restorers.set(connection, () => {
            observer.mockRestore();
          });
        };
        const h: SetupHarness = yield* makeSetupHarness({
          readerWorker: true,
          wrapWorker: (worker) => ({
            ...worker,
            createSetupParent: (...args) =>
              Effect.sync(() => mutations++).pipe(
                Effect.andThen(worker.createSetupParent(...args)),
              ),
          }),
          wrapJournal: (journal) => ({
            ...journal,
            reserve: (input, admission) =>
              journal.reserve(
                input,
                admission && {
                  ...admission,
                  checkLive: Effect.gen(function* () {
                    const [active] = Option.getOrThrow(
                      yield* Effect.serviceOption(h.sql.transactionService),
                    );
                    observe(active);
                    const index = ++guards;
                    const live = yield* admission.checkLive;
                    const pause = Deferred.succeed(reached, undefined).pipe(
                      Effect.andThen(Deferred.await(resume)),
                    );
                    if (beforeWriter && index === 1) yield* h.sql.afterCommit(pause);
                    if (!beforeWriter && index === 2) yield* pause;
                    return live;
                  }),
                },
              ),
          }),
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const restore of restorers.values()) restore();
          }),
        );
        yield* Effect.gen(function* () {
          const operations = yield* Operations.SkillPlacementOperations;
          const expiring = cut === "expiry-before-writer" || cut === "expiry-after-writer";
          const binding = yield* bindingFor(expiring ? Duration.seconds(2) : undefined);
          const input = yield* freshInput(operations, binding);
          // Keep the failure observable even if the fixture never reaches reserve.
          const caller = yield* Effect.forkScoped(
            operations
              .applyOperation(binding, input)
              .pipe(Effect.ensuring(Deferred.succeed(reached, undefined)), Effect.result),
          );
          yield* Deferred.await(reached);
          assert.strictEqual(events.length, beforeWriter ? 1 : 2);
          const update =
            h.sql`UPDATE auth_sessions SET scopes = ${JSON.stringify(scopes.slice(0, 2))} WHERE session_id = ${binding.sessionId}`.pipe(
              Effect.andThen(Deferred.succeed(updated, undefined)),
            );
          if (expiring) yield* TestClock.adjust(Duration.seconds(2));
          if (cut === "scope-first") yield* update;
          if (cut === "writer-first") {
            yield* Effect.forkScoped(update, { startImmediately: true });
            assert.isFalse(yield* Deferred.isDone(updated));
          }
          yield* Deferred.succeed(resume, undefined);
          const result = yield* Fiber.join(caller);
          assert.strictEqual(result._tag === "Failure" && result.failure.reason, "stale-grant");
          if (result._tag === "Failure") assert.isUndefined(result.failure.opId);
          const grants = [
            ["grant", 1],
            ["grant", 2],
          ];
          assert.deepEqual(
            events.map(({ kind, guard }) => [kind, guard]),
            beforeWriter ? grants : [...grants, ["insert", 2]],
          );
          assert.notStrictEqual(
            events[0]!.connection,
            events[1]!.connection,
            "The preflight reader and admission writer must be distinct",
          );
          if (!beforeWriter)
            assert.strictEqual(
              events[1]!.connection,
              events[2]!.connection,
              "The grant SELECT must execute on the handle that inserts the operation",
            );
          const counts = yield* h.sql<{ rows: number; steps: number; claims: number }>`
          SELECT (SELECT count(*) FROM skill_operations) AS rows,
                 (SELECT count(*) FROM skill_operation_steps) AS steps,
                 (SELECT count(*) FROM skill_operation_claims) AS claims
        `;
          if (beforeWriter) {
            assert.deepStrictEqual(counts[0], { rows: 0, steps: 0, claims: 0 });
            assert.strictEqual(mutations, 0);
          } else {
            assert.strictEqual(counts[0]?.rows, 1);
            assert.strictEqual(counts[0]?.steps, 2);
            assert.strictEqual(mutations, 2);
          }
        }).pipe(
          Effect.provide(
            fixture({
              sql: h.sql,
              journal: h.journal,
              executor: h.executor,
              setup: h.setup,
              wrapProof: (check) => {
                let proofs = 0;
                return (binding) =>
                  Effect.suspend(() =>
                    cut === "writer-first" && ++proofs === 5
                      ? Deferred.await(updated).pipe(Effect.andThen(check(binding)))
                      : check(binding),
                  );
              },
            }),
          ),
        );
      }),
  );

  it.effect.each(["live", "revoked", "single", "cleanup", "mixed"] as const)(
    "sanitizes both replies from a recovered COMMIT cut (%s, R-99z)",
    (state) =>
      Effect.gen(function* () {
        const committed = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const probing = yield* Deferred.make<void>();
        let readyToJoin = false;
        let acceptedWrites = 0;
        let reasons: string[] = [];
        const h = yield* makeSetupHarness({
          wrapJournal: (journal) => ({
            ...journal,
            reserve: (input, admission) => {
              const refused = journal.reserve({ ...input, steps: [] }, admission);
              const defect = Effect.die("private COMMIT sentinel");
              const acknowledgement =
                state === "single"
                  ? refused
                  : state === "cleanup"
                    ? refused.pipe(Effect.ensuring(defect))
                    : state === "mixed"
                      ? refused.pipe(
                          Effect.catch((failure) =>
                            Effect.failCause(
                              Cause.combine(
                                Cause.fail(failure),
                                Cause.die("private COMMIT sentinel"),
                              ),
                            ),
                          ),
                        )
                      : defect;
              return journal.reserve(input, admission).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    acceptedWrites++;
                  }),
                ),
                Effect.andThen(Deferred.succeed(committed, undefined)),
                Effect.andThen(Deferred.await(resume)),
                Effect.andThen(acknowledgement),
                Effect.tapCause((cause) =>
                  Effect.sync(() => {
                    reasons = cause.reasons.map((reason) => reason._tag);
                  }),
                ),
              );
            },
          }),
        });
        yield* Effect.gen(function* () {
          const operations = yield* Operations.SkillPlacementOperations;
          const sessions = yield* SessionStore.SessionStore;
          const binding = yield* bindingFor();
          const input = yield* freshInput(operations, binding);
          const apply = operations.applyOperation(binding, input).pipe(Effect.result);
          const first = yield* Effect.forkScoped(
            apply.pipe(Effect.ensuring(Deferred.succeed(committed, undefined))),
          );
          yield* Deferred.await(committed);
          readyToJoin = true;
          const exact = yield* Effect.forkScoped(apply);
          yield* Deferred.await(probing);
          exact.currentDispatcher.flush();
          assert.isUndefined(exact.pollUnsafe());
          if (state === "revoked") yield* sessions.revoke(binding.sessionId);
          yield* Deferred.succeed(resume, undefined);
          const firstReply = yield* Fiber.join(first);
          const joinerReply = yield* Fiber.join(exact);
          assert.strictEqual(
            firstReply._tag === "Failure" && firstReply.failure.reason,
            state === "revoked"
              ? "stale-grant"
              : state === "single"
                ? "invalid-plan"
                : "storage-error",
          );
          assert.notInclude(JSON.stringify(firstReply), "sentinel");
          const row = yield* h.journal.findByRequest(binding.sessionId, input.requestId);
          assert.isDefined(row);
          assert.strictEqual(acceptedWrites, 1);
          if (firstReply._tag === "Failure") assert.isUndefined(firstReply.failure.opId);
          assert.deepEqual(
            reasons,
            state === "single"
              ? ["Fail"]
              : state === "cleanup"
                ? ["Die", "Die"]
                : state === "mixed"
                  ? ["Fail", "Die"]
                  : ["Die"],
          );
          if (state !== "revoked") {
            assert.strictEqual(
              joinerReply._tag === "Success" && joinerReply.success.receipt,
              "existing",
            );
            assert.strictEqual(
              joinerReply._tag === "Success" && joinerReply.success.opId,
              row?.opId,
            );
          } else {
            assert.strictEqual(
              joinerReply._tag === "Failure" && joinerReply.failure.reason,
              "stale-grant",
            );
            if (joinerReply._tag === "Failure") assert.isUndefined(joinerReply.failure.opId);
          }
        }).pipe(
          Effect.provide(
            fixture({
              sql: h.sql,
              journal: h.journal,
              setup: h.setup,
              executor: {
                ...h.executor,
                probeApply: (input) =>
                  Effect.suspend(() =>
                    (readyToJoin ? Deferred.succeed(probing, undefined) : Effect.void).pipe(
                      Effect.andThen(h.executor.probeApply(input)),
                    ),
                  ),
              },
            }),
          ),
        );
      }),
  );

  it.effect("replays the retained inverse families under the exact issuer", () =>
    Effect.gen(function* () {
      const h = yield* makeSetupHarness();
      yield* Effect.gen(function* () {
        const operations = yield* Operations.SkillPlacementOperations;
        const binding = yield* bindingFor();
        const sibling = yield* bindingFor();
        const cases = [
          ["undo-setup", "setup", "undo"],
          ["undo-install-copy", "remove-copy", "undo"],
          ["undo-update-copy", "update", "undo"],
          ["undo-remove-copy", "install-copy", "undo"],
          ["repair-copy", "update", "repair"],
        ] as const;
        for (const [action, kind, direction] of cases) {
          const reviewId = Ops.SkillOperationReviewId.make("8".repeat(32));
          const requestId = Ops.SkillOperationRequestId.make(action);
          const input = { requestId, reviewId, operationClass: "filesystem" } as const;
          const reviewIdDigest =
            "sha256:" +
            NodeCrypto.createHash("sha256")
              .update("t3-skill-review-id:v1\0" + reviewId)
              .digest("hex");
          const { operation } = yield* h.journal.reserve({
            issuerSessionId: binding.sessionId,
            requestId,
            kind,
            targetIdentity: Ops.SkillOperationTargetIdentity.make(action),
            preconditionDigest: "a".repeat(64),
            plan: {
              executorVersion: 1,
              reviewIdDigest,
              direction,
              operationClass: "filesystem",
              action,
              plan: {},
            },
            steps: [{ preimage: "before", postimage: "after", undo: null }],
          });
          yield* h.journal.finish(operation.opId, "conflict");
          const result = yield* operations.applyUndo(binding, input);
          assert.strictEqual(result.opId, operation.opId);
          assert.strictEqual(result.receipt, "existing");
          assert.strictEqual(
            (yield* Effect.flip(operations.applyOperation(binding, input))).reason,
            "request-conflict",
          );
          assert.strictEqual(
            (yield* Effect.flip(operations.applyUndo(sibling, input))).reason,
            "review-invalid",
          );
        }
      }).pipe(
        Effect.provide(
          fixture({ sql: h.sql, journal: h.journal, executor: h.executor, setup: h.setup }),
        ),
      );
    }),
  );
});
