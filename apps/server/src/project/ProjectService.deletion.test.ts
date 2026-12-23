import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  type ContextRescueOrder,
  EventId,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import {
  SkillOperationRequestId,
  SkillOperationTargetIdentity,
  type SkillOperationId,
} from "@t3tools/contracts/skillOperations";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { OrchestrationEffectRequestV2 } from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionReplay from "../orchestration-v2/testkit/ProjectionReplay.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import { planThreadDeletion } from "../orchestration-v2/ThreadDeletion.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectSettingsOverrideSweep from "../provider/ProjectSettingsOverrideSweep.ts";
import * as ServerSettings from "../serverSettings.ts";
import { layerPlacementChanges } from "../skills/SkillOperationExecutor.ts";
import * as Journal from "../skills/SkillOperationJournal.ts";
import {
  applyFreshSetup,
  isSupportedPosixHost,
  makeSetupHarness,
  makeSqlFailure,
  ordinarySession,
  PRIMARY_PROJECT_ID,
  TEST_ENVIRONMENT_ID,
} from "../skills/skillSetup.fixture.ts";
import {
  SkillPlacementChanges,
  type SkillPlacementChange,
} from "../skills/SkillPlacementChanges.ts";
import * as Placements from "../skills/SkillPlacementStore.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const layerEventPersistence = EventSink.layer.pipe(
  Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
);
const layerProjectServices = Layer.mergeAll(
  LegacyV1ThreadImporter.layer.pipe(Layer.provideMerge(layerEventPersistence)),
  ProjectionReplay.layer.pipe(Layer.provide(layerEventPersistence)),
  OrchestrationEventStore.layer,
  ProjectStore.layer,
  IdAllocator.layer,
  ThreadCommandExecutor.layer,
  layerPlacementChanges,
  Placements.SkillPlacementStore.layer,
  Layer.succeed(WorkspacePaths.WorkspacePaths, {
    normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
      Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
  }),
).pipe(
  Layer.provideMerge(
    ProjectEnrichmentService.layer.pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
            resolve: () => Effect.succeed(null),
          }),
          Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
            invalidate: () => Effect.void,
            resolvePath: () => Effect.succeed(null),
          }),
        ),
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
);
const layerTestConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "project-deletion-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));
const layerServices = Layer.merge(layerProjectServices, Journal.layer);
const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provideMerge(layerTestConfig));
const layerDeletionTest = layerServices.pipe(Layer.provideMerge(layerDatabase));
const decodeEffectRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationEffectRequestV2),
);

const seedProject = Effect.fn("ProjectDeletionTest.seedProject")(function* (projectId: ProjectId) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects (
      project_id, title, workspace_root, default_model_selection_json,
      scripts_json, created_at, updated_at, deleted_at
    ) VALUES (
      ${projectId}, 'Deletion test', ${`/work/${projectId}`}, NULL,
      '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL
    )
  `;
});

function nativeThreadCreated(projectId: ProjectId, threadId: ThreadId) {
  const createdAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const payload: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: threadId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt,
    updatedAt: createdAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  return {
    id: EventId.make(`created:${threadId}`),
    type: "thread.created" as const,
    threadId,
    providerInstanceId,
    occurredAt: createdAt,
    payload,
  };
}

const inverseBytes = new TextEncoder().encode("saved skill");
const skillReservation = (
  requestId: string,
  sessionId: string,
  undo: Uint8Array | null = null,
) => ({
  issuerSessionId: AuthSessionId.make(sessionId),
  requestId: SkillOperationRequestId.make(requestId),
  targetIdentity: SkillOperationTargetIdentity.make(`target:${requestId}`),
  kind: "update" as const,
  preconditionDigest: "a".repeat(64),
  plan: {},
  steps: [{ preimage: "before", postimage: "after", undo }],
});

const skillAdmission = (
  projectId: ProjectId | null,
  root: string,
): Journal.SkillOperationAdmission => ({
  projectId,
  claims: [
    { logicalRootKey: `project:${root}`, physicalRootKey: `physical:${root}`, leafKey: "skill" },
  ],
  checkLive: Effect.succeed(true),
});

it.effect.each(["pending", "repair-required"] as const)(
  "refuses project deletion with %s Skills work before deleting children or settings",
  (status) =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const service = yield* ProjectService.make;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const journal = yield* Journal.SkillOperationJournal;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:skills-blocked");
      const threadId = ThreadId.make("thread:skills-blocked");
      yield* seedProject(projectId);
      yield* serverSettings.updateSettings({
        projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } },
      });
      yield* eventSink.write({ events: [nativeThreadCreated(projectId, threadId)] });
      const reservation = skillReservation("first", "skills-client");
      const { operation } = yield* journal.reserve(
        reservation,
        skillAdmission(projectId, "blocked"),
      );
      if (status === "repair-required") yield* journal.finish(operation.opId, status);
      const commandId = CommandId.make("keep-children-on-refusal");
      for (const force of [false, true]) {
        const failure = yield* service.delete({ commandId, projectId, force }).pipe(Effect.flip);
        assert.equal(failure._tag, "ProjectSkillsRetirementBlockedError");
        assert.propertyVal(failure, "reason", status);
        assert.propertyVal(failure, "projectId", projectId);
        assert.match(
          failure.message,
          status === "pending"
            ? /finish.*retry.*start the owning server.*startup can classify.*retry/i
            : /repair.*acknowledge.*retry/i,
        );
      }
      assert.isNull((yield* projections.getThreadProjection(threadId)).thread.deletedAt);
      assert.isTrue(Option.isSome(yield* service.getById(projectId)));
      assert.isTrue(
        (yield* serverSettings.getSettings).projectSettingsOverrides[projectId]?.defaultAutoPull,
      );
      assert.deepEqual(
        yield* sql`SELECT 1 FROM orchestration_events WHERE event_type IN ('thread.deleted', 'project.deleted')`,
        [],
      );
      assert.deepEqual(
        yield* sql`SELECT 1 FROM orchestration_command_receipts WHERE command_id = ${commandId}`,
        [],
      );
      assert.deepEqual(
        yield* sql`SELECT 1 FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId}`,
        [],
      );

      if (status === "pending") yield* journal.finish(operation.opId, "conflict");
      else yield* journal.retireRepair(operation.opId);
      assert.isNotNull((yield* service.delete({ commandId, projectId, force: true })).deletedAt);
      assert.isNotNull((yield* projections.getThreadProjection(threadId)).thread.deletedAt);
    }).pipe(Effect.provide(layerDeletionTest)),
);

it.effect.each(["forward", "undo"] as const)(
  "retires interrupted %s Setup with the project after refusing deletion while it is pending",
  (mode) =>
    Effect.gen(function* () {
      if (!(yield* isSupportedPosixHost)) return;
      const stepDone = yield* Deferred.make<void>();
      const releaseStep = yield* Deferred.make<void>();
      const pauseAfterStep = Deferred.succeed(stepDone, undefined).pipe(
        Effect.andThen(Deferred.await(releaseStep)),
      );
      let interruptSetup = false;
      const fixture = yield* makeSetupHarness({
        initGit: true,
        wrapWorker: (worker) => ({
          ...worker,
          createSetupParent: (proof, expected) =>
            worker
              .createSetupParent(proof, expected)
              .pipe(Effect.tap(() => (mode === "forward" ? pauseAfterStep : Effect.void))),
          removeSetupClaudeAlias: (proof, parent, expected) =>
            worker
              .removeSetupClaudeAlias(proof, parent, expected)
              .pipe(Effect.tap(() => pauseAfterStep)),
        }),
        wrapJournal: (journal) => ({
          ...journal,
          markStepDone: (opId, ordinal, receipt) =>
            interruptSetup && ordinal === 0
              ? Effect.fail(makeSqlFailure("first Setup marker failed"))
              : journal.markStepDone(opId, ordinal, receipt),
        }),
      });
      const original =
        mode === "undo"
          ? (yield* applyFreshSetup(fixture, { includeClaudeAlias: true, requestId: "seed-setup" }))
              .applied.operation
          : undefined;
      const owner = { session: ordinarySession(), environmentId: TEST_ENVIRONMENT_ID };
      const preview =
        original === undefined
          ? yield* fixture.setup.previewSetup({
              ...owner,
              destination: { kind: "registered", projectId: PRIMARY_PROJECT_ID },
              includeClaudeAlias: true,
            })
          : yield* fixture.setup.previewUndoSetup({ ...owner, opId: original.opId });
      if (preview.status !== "ready") return assert.fail("Expected a ready Setup review");
      const applyInput = {
        ...owner,
        reviewId: preview.reviewId,
        requestId: SkillOperationRequestId.make("interrupt-setup"),
      };
      const setup =
        original === undefined
          ? fixture.setup.applySetup(applyInput)
          : fixture.setup.applyUndoSetup(applyInput);
      const dependencies = Layer.merge(
        Layer.succeed(SqlClient.SqlClient, fixture.sql),
        Layer.succeed(Journal.SkillOperationJournal, fixture.journal),
      );
      yield* Effect.gen(function* () {
        const service = yield* ProjectService.make;
        const sql = fixture.sql;
        const commandId = CommandId.make("delete-interrupted-setup");
        const command = { commandId, projectId: PRIMARY_PROJECT_ID, force: true };
        interruptSetup = true;
        const work = yield* Effect.forkChild(setup);
        const events = sql`SELECT 1 FROM orchestration_events WHERE command_id = ${commandId}`;
        const receipts = sql`SELECT 1 FROM orchestration_command_receipts WHERE command_id = ${commandId}`;
        yield* Effect.gen(function* () {
          yield* Deferred.await(stepDone);
          const pending = yield* service.delete(command).pipe(Effect.flip);
          assert.deepInclude(pending, {
            _tag: "ProjectSkillsRetirementBlockedError",
            reason: "pending",
          });
          assert.isEmpty(yield* events);
          assert.isEmpty(yield* receipts);
        }).pipe(Effect.ensuring(Deferred.succeed(releaseStep, undefined)));
        const { operation } = yield* Fiber.join(work);
        const { opId } = operation;
        const claims = sql`SELECT 1 FROM skill_operation_claims WHERE op_id = ${opId}`;
        assert.equal(operation.status, "repair-required");
        assert.equal(operation.projectId, PRIMARY_PROJECT_ID);
        assert.isNotEmpty(yield* claims);
        assert.deepInclude(
          yield* fixture.setup.previewUndoSetup({ ...owner, opId: original?.opId ?? opId }),
          { status: "refused", reason: "undo-unavailable" },
        );

        const moved = `${fixture.repository}-moved`;
        yield* fixture.fs.rename(fixture.repository, moved);
        const agents = fixture.path.join(moved, ".agents");
        assert.isTrue(yield* fixture.fs.exists(agents));
        yield* sql`
          CREATE TRIGGER abort_setup_retirement BEFORE UPDATE ON orchestration_command_receipts
          WHEN NEW.command_type = 'project.delete' BEGIN SELECT RAISE(ABORT, 'cut before commit'); END
        `;
        const attempt = yield* service.delete(command).pipe(Effect.result);
        assert.equal(attempt._tag, "Failure");
        assert.equal(
          (yield* fixture.journal.findById(opId, { includePaths: false }))?.status,
          "repair-required",
        );
        assert.isNotEmpty(yield* claims);
        assert.isEmpty(yield* events);
        assert.isEmpty(yield* receipts);
        yield* sql`DROP TRIGGER abort_setup_retirement`;

        const deleted = yield* service.delete(command);
        const retired = yield* fixture.journal.findById(opId, { includePaths: false });
        assert.isNotNull(deleted.deletedAt);
        assert.deepInclude(retired, { projectId: PRIMARY_PROJECT_ID, status: "retired" });
        assert.isEmpty(yield* claims);
        if (original !== undefined) {
          assert.equal(
            (yield* fixture.journal.findById(original.opId, { includePaths: false }))?.status,
            "retired",
          );
        }
        assert.isTrue(yield* fixture.fs.exists(agents));
        assert.deepEqual(yield* service.delete(command), deleted);
        assert.deepEqual(yield* fixture.journal.findById(opId, { includePaths: false }), retired);
        assert.lengthOf(yield* events, 1);
        assert.lengthOf(yield* receipts, 1);
      }).pipe(Effect.provide(layerProjectServices.pipe(Layer.provideMerge(dependencies))));
    }).pipe(Effect.provide(layerTestConfig)),
);

it.effect("keeps Skills admission closed while a force-delete awaits a child commit", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const journal = yield* Journal.SkillOperationJournal;
    const projectId = ProjectId.make("fenced-project");
    const threadId = ThreadId.make("fenced-child");
    yield* seedProject(projectId);
    yield* eventSink.write({ events: [nativeThreadCreated(projectId, threadId)] });
    const childEntered = yield* Deferred.make<void>();
    const releaseChild = yield* Deferred.make<void>();
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(EventSink.EventSinkV2, {
        ...eventSink,
        commitCommand: (input) =>
          Deferred.succeed(childEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseChild)),
            Effect.andThen(eventSink.commitCommand(input)),
          ),
      }),
    );
    const deleting = yield* service
      .delete({ commandId: CommandId.make("force-delete"), projectId, force: true })
      .pipe(Effect.forkChild);
    yield* Deferred.await(childEntered);
    const result = yield* journal
      .reserve(skillReservation("late", "another-client"), skillAdmission(projectId, "fenced"))
      .pipe(Effect.result);
    yield* Deferred.succeed(releaseChild, undefined);
    assert.equal(result._tag, "Failure");
    if (result._tag === "Failure") assert.propertyVal(result.failure, "reason", "target-conflict");
    assert.isNotNull((yield* Fiber.join(deleting)).deletedAt);
  }).pipe(Effect.provide(layerDeletionTest)),
);

const seedOwnedSkill = Effect.fn("ProjectDeletionTest.seedOwnedSkill")(function* (
  projectId: ProjectId | null,
  operationId: SkillOperationId,
  index: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const placementId = String(index).repeat(32);
  const digest = `sha256:${"a".repeat(64)}`;
  const scope = projectId === null ? "environment" : "project";
  const checkout = projectId === null ? "environment" : "registered";
  yield* sql`
    INSERT INTO skill_placements (placement_id, scope_kind, project_id, checkout_key, root_kind,
      leaf, leaf_key, mode, package_id, revision_id, component_id, intent, installed_fingerprint,
      row_version, created_at, updated_at, last_operation_id)
    VALUES (${placementId}, ${scope}, ${projectId}, ${projectId === null ? null : checkout},
      '.agents/skills', 'skill', 'skill', 'copy', 'pkg', ${digest}, 'skill', 'active', ${digest},
      1, 0, 0, ${operationId})
  `;
  yield* sql`
    INSERT INTO skill_realizations (placement_id, checkout_key, alias_kind, checkout_locator_json,
      owned_root_id, leaf, leaf_key, entry_identity, tree_fingerprint, revision_id, observed_state)
    VALUES (${placementId}, ${checkout}, 'neutral', '{}', ${`physical:${index}`}, 'skill', 'skill',
      'dev:1:ino:41', ${digest}, ${digest}, 'present')
  `;
});

it.effect(
  "rolls back project event, receipt, and Skills retirement together and replays without retirement",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const service = yield* ProjectService.make;
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const journal = yield* Journal.SkillOperationJournal;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("retire-skills");
      const otherProject = ProjectId.make("keep-skills");
      const commandId = CommandId.make("delete-skills-project");
      const workspaceRoot = yield* fs.makeTempDirectoryScoped();
      const changes = yield* SkillPlacementChanges;
      const notices: SkillPlacementChange[] = [];
      yield* changes.subscribe((notice) => {
        notices.push(notice);
      });
      const skillFolder = path.join(workspaceRoot, ".agents", "skills", "skill");
      const skillFile = path.join(skillFolder, "SKILL.md");
      const linkPath = path.join(path.dirname(skillFolder), "another-skill");
      const excludes = path.join(workspaceRoot, ".git", "info", "exclude");
      yield* fs.makeDirectory(skillFolder, { recursive: true });
      yield* fs.makeDirectory(path.dirname(excludes), { recursive: true });
      yield* fs.writeFileString(skillFile, "keep the working copy");
      yield* fs.writeFileString(excludes, "keep the exclude block");
      yield* fs.symlink(skillFolder, linkPath);
      yield* service.create({
        commandId: CommandId.make("register-skills-project"),
        projectId,
        title: "Skills",
        workspaceRoot,
      });
      yield* seedProject(otherProject);
      const operationIds = yield* Effect.forEach([projectId, otherProject, null], (owner, index) =>
        Effect.gen(function* () {
          const request = skillReservation(`existing-${index}`, "skills-client", inverseBytes);
          const { operation } = yield* journal.reserve(
            request,
            skillAdmission(owner, String(index)),
          );
          yield* journal.markStepDone(operation.opId, 0);
          yield* journal.finish(operation.opId, "applied");
          yield* seedOwnedSkill(owner, operation.opId, index + 1);
          return operation.opId;
        }),
      );
      const [retiredId] = operationIds;
      const undoRoot = path.join(stateDir, "library", "undo", "v1");
      const ownership = sql<{
        placement_id: string;
      }>`SELECT placement_id FROM skill_placements ORDER BY placement_id`;
      const realizations = sql<{
        placement_id: string;
      }>`SELECT placement_id FROM skill_realizations ORDER BY placement_id`;
      const projectEvent = sql`SELECT 1 FROM orchestration_events WHERE command_id = ${commandId}`;
      const commandReceipt = sql`SELECT 1 FROM orchestration_command_receipts WHERE command_id = ${commandId}`;
      yield* sql`
      CREATE TRIGGER inject_retirement_debt AFTER UPDATE OF deleted_at ON projection_projects
      WHEN NEW.deleted_at IS NOT NULL BEGIN
        INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
          operation_kind, schema_version, precondition_digest, plan_json, reserved_bytes,
          created_at, project_id, status)
        VALUES ('ffffffffffffffffffffffffffffffff', 'fixture', 'late', 'target:late',
          'update', 1, 'fixture', '{}', 0, 0, NEW.project_id, 'pending');
      END
    `;
      const lateRefusal = yield* service.delete({ commandId, projectId }).pipe(Effect.flip);
      assert.equal(lateRefusal._tag, "ProjectSkillsRetirementBlockedError");
      assert.propertyVal(lateRefusal, "reason", "pending");
      assert.deepEqual(yield* projectEvent, []);
      assert.deepEqual(yield* commandReceipt, []);
      assert.lengthOf(yield* ownership, 3);
      assert.sameMembers(yield* fs.readDirectory(undoRoot), operationIds);
      yield* sql`DROP TRIGGER inject_retirement_debt`;
      yield* sql`
      CREATE TRIGGER abort_final_project_receipt BEFORE UPDATE ON orchestration_command_receipts
      WHEN NEW.command_type = 'project.delete' BEGIN SELECT RAISE(ABORT, 'cut before commit'); END
    `;
      const refused = yield* service.delete({ commandId, projectId }).pipe(Effect.flip);
      assert.equal(refused._tag, "ProjectOperationError");
      assert.deepEqual(yield* projectEvent, []);
      assert.deepEqual(yield* commandReceipt, []);
      assert.isTrue(Option.isSome(yield* service.getById(projectId)));
      assert.lengthOf(yield* ownership, 3);
      assert.lengthOf(yield* realizations, 3);
      assert.sameMembers(yield* fs.readDirectory(undoRoot), operationIds);
      assert.equal(
        (yield* journal.findById(retiredId!, { includePaths: false }))?.status,
        "applied",
      );
      assert.deepEqual((yield* journal.readUndo(retiredId!, "filesystem")).preimages, [
        inverseBytes,
      ]);
      assert.deepEqual(notices, []);

      yield* sql`DROP TRIGGER abort_final_project_receipt`;
      const deleted = yield* service.delete({ commandId, projectId });
      const expectedSurvivors = [
        { placement_id: "2".repeat(32) },
        { placement_id: "3".repeat(32) },
      ];
      assert.isNotNull(deleted.deletedAt);
      assert.deepEqual(yield* ownership, expectedSurvivors);
      assert.deepEqual(yield* realizations, expectedSurvivors);
      assert.sameMembers(yield* fs.readDirectory(undoRoot), operationIds.slice(1));
      const receipt = yield* journal.findById(retiredId!, { includePaths: false });
      assert.equal(receipt?.status, "retired");
      for (const keptId of operationIds.slice(1)) {
        assert.deepEqual((yield* journal.readUndo(keptId, "filesystem")).preimages, [inverseBytes]);
      }
      assert.equal(yield* fs.readFileString(skillFile), "keep the working copy");
      assert.equal(yield* fs.readLink(linkPath), skillFolder);
      assert.equal(yield* fs.readFileString(excludes), "keep the exclude block");

      yield* events
        .readApplicationEvents({
          afterSequence: 0,
          throughSequence: yield* events.latestApplicationSequence,
        })
        .pipe(
          Stream.runForEach((event) =>
            "aggregateKind" in event ? projectStore.apply(event) : Effect.void,
          ),
        );
      assert.deepEqual(yield* service.delete({ commandId, projectId }), deleted);
      assert.lengthOf(yield* projectEvent, 1);
      assert.lengthOf(yield* commandReceipt, 1);
      assert.deepEqual(yield* ownership, expectedSurvivors);
      assert.deepEqual(yield* realizations, expectedSurvivors);
      assert.deepEqual(yield* journal.findById(retiredId!, { includePaths: false }), receipt);
      assert.deepEqual(notices, [{ kind: "project-retired", projectId }]);
    }).pipe(Effect.provide(layerDeletionTest)),
);

it.effect(
  "leaves retirement durable when archive cleanup is lost and startup reclaims the private bytes",
  () =>
    Effect.gen(function* () {
      const { stateDir, dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const projectId = ProjectId.make("lost-cleanup-project");
      const commandId = CommandId.make("delete-before-cleanup");
      const request = skillReservation("lost-cleanup", "skills-client", inverseBytes);
      const undoRoot = path.join(stateDir, "library", "undo", "v1");
      const cleanupFault = FileSystem.make({
        ...fs,
        remove: (target, options) =>
          path.dirname(target) === undoRoot
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "remove",
                  pathOrDescriptor: target,
                }),
              )
            : fs.remove(target, options),
      });
      const runtime = layerServices.pipe(
        Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath)),
      );
      const opId = yield* Effect.gen(function* () {
        const service = yield* ProjectService.make;
        const journal = yield* Journal.SkillOperationJournal;
        yield* seedProject(projectId);
        const { operation } = yield* journal.reserve(
          request,
          skillAdmission(projectId, "lost-cleanup"),
        );
        yield* journal.markStepDone(operation.opId, 0);
        yield* journal.finish(operation.opId, "applied");
        yield* seedOwnedSkill(projectId, operation.opId, 1);
        assert.isNotNull((yield* service.delete({ commandId, projectId })).deletedAt);
        return operation.opId;
      }).pipe(Effect.provide(runtime), Effect.provideService(FileSystem.FileSystem, cleanupFault));
      assert.deepEqual(yield* fs.readFile(path.join(undoRoot, opId, "0.bin")), inverseBytes);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ProjectService.make;
        const journal = yield* Journal.SkillOperationJournal;
        assert.isTrue(Option.isNone(yield* service.getById(projectId)));
        assert.equal(
          (yield* journal.findByRequest(request.issuerSessionId, request.requestId))?.status,
          "retired",
        );
        assert.deepEqual(yield* sql`SELECT 1 FROM skill_realizations`, []);
        assert.deepEqual(
          yield* journal.classifyOnStart(() => Effect.die("Unexpected observation")),
          [],
        );
        assert.deepEqual(yield* fs.readDirectory(undoRoot), []);
        assert.isNotNull((yield* service.delete({ commandId, projectId })).deletedAt);
        assert.lengthOf(
          yield* sql`SELECT 1 FROM orchestration_events WHERE command_id = ${commandId}`,
          1,
        );
      }).pipe(Effect.provide(Layer.fresh(runtime)));
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "project-retirement-cut-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect("publishes another project's title change while private archive removal is paused", () =>
  Effect.gen(function* () {
    const { stateDir, dbPath } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const undoRoot = path.join(stateDir, "library", "undo", "v1");
    const removalStarted = yield* Deferred.make<void>();
    const releaseRemoval = yield* Deferred.make<void>();
    const pausedCleanup = FileSystem.make({
      ...fs,
      remove: (target, options) =>
        path.dirname(target) === undoRoot
          ? Deferred.succeed(removalStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseRemoval)),
              Effect.andThen(fs.remove(target, options)),
            )
          : fs.remove(target, options),
    });
    const runtime = layerServices.pipe(Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath)));
    yield* Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const journal = yield* Journal.SkillOperationJournal;
      const store = yield* EventStore.EventStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("remove-archive");
      const other = ProjectId.make("update-during-removal");
      yield* seedProject(projectId);
      yield* seedProject(other);
      const { operation } = yield* journal.reserve(
        skillReservation("archive", "skills-client", inverseBytes),
        skillAdmission(projectId, "archive"),
      );
      yield* journal.markStepDone(operation.opId, 0);
      yield* journal.finish(operation.opId, "applied");
      const published: string[] = [];
      const publishCommitted = store.publishCommitted;
      using publish = vi.spyOn(store, "publishCommitted");
      publish.mockImplementation((events) =>
        publishCommitted(events).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              for (const event of events) {
                if ("aggregateKind" in event) published.push(event.type);
              }
            }),
          ),
        ),
      );
      const commandId = CommandId.make("delete-with-paused-removal");
      const deleting = yield* service.delete({ commandId, projectId }).pipe(Effect.forkChild);
      yield* Effect.gen(function* () {
        yield* Deferred.await(removalStarted);
        assert.deepEqual(
          yield* sql`SELECT status FROM orchestration_command_receipts WHERE command_id = ${commandId}`,
          [{ status: "accepted" }],
        );
        assert.equal(
          (yield* journal.findById(operation.opId, { includePaths: false }))?.status,
          "retired",
        );
        const writingTitleReceipt = yield* Deferred.make<void>();
        const updating = yield* service
          .update({
            commandId: CommandId.make("title-while-removing-archive"),
            projectId: other,
            title: "Updated",
          })
          .pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              const [query] = statement.compile();
              return query.includes("orchestration_command_receipts") && /DO UPDATE/i.test(query)
                ? Deferred.succeed(writingTitleReceipt, undefined).pipe(Effect.as(statement))
                : Effect.succeed(statement);
            }),
            Effect.forkChild,
          );
        yield* Deferred.await(writingTitleReceipt);
        assert.equal(published[0], "project.deleted");
        const updated = yield* Fiber.join(updating);
        assert.equal(updated.title, "Updated");
        assert.deepEqual(published, ["project.deleted", "project.meta-updated"]);
        assert.isTrue(yield* fs.exists(path.join(undoRoot, operation.opId, "0.bin")));
      }).pipe(Effect.ensuring(Deferred.succeed(releaseRemoval, undefined)));
      assert.isNotNull((yield* Fiber.join(deleting)).deletedAt);
      assert.isFalse(yield* fs.exists(path.join(undoRoot, operation.opId)));
    }).pipe(Effect.provide(runtime), Effect.provideService(FileSystem.FileSystem, pausedCleanup));
  }).pipe(Effect.provide(layerTestConfig)),
);

it.effect("counts indexed retirement probes for a workspace writer's project", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const service = yield* ProjectService.make;
    const projectId = ProjectId.make("ordinary-delete");
    yield* seedProject(projectId);
    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const controls: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        if (options.name === "BEGIN" || options.name === "COMMIT") controls.push(options.name);
        return new Tracer.NativeSpan(options);
      },
    });
    yield* service.delete({ commandId: CommandId.make("ordinary-delete-command"), projectId }).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Effect.sync(() => {
          statements.push(statement.compile());
          return statement;
        }),
      ),
      Effect.withTracer(tracer),
    );
    const skillStatements = statements.filter(([statement]) => /\bskill_\w+/u.test(statement));
    const checkoutStatements = statements.filter(([query]) =>
      /\bgit_checkout_bindings\b/u.test(query),
    );
    assert.deepEqual(
      {
        unchangedStatements: statements.length - skillStatements.length - checkoutStatements.length,
        checkoutStatements: checkoutStatements.map(([query]) => query.trim().split(" ")[0]),
        skillStatements: skillStatements.map(([statement]) => statement.trim().split(" ")[0]),
        controls,
      },
      {
        unchangedStatements: 10,
        checkoutStatements: ["DELETE"],
        skillStatements: ["SELECT", "SELECT", "DELETE", "SELECT"],
        controls: ["BEGIN", "COMMIT", "BEGIN", "COMMIT"],
      },
    );
    for (const [statement, parameters] of skillStatements) {
      const plan = yield* sql.unsafe<{ detail: string }>(
        `EXPLAIN QUERY PLAN ${statement}`,
        parameters,
      );
      assert.match(
        plan[0]?.detail ?? "",
        /skill_(operations_project_status|placements_project)_idx/u,
      );
    }
  }).pipe(Effect.provide(layerDeletionTest)),
);

it.effect("retries a partial project deletion without repeating child events or cleanup", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:partial-deletion");
    const threadIds = [ThreadId.make("thread:delete-a"), ThreadId.make("thread:delete-b")] as const;
    const commandId = CommandId.make("command:partial-project-delete");
    yield* seedProject(projectId);
    yield* TestClock.setTime(Date.parse("2026-09-04T12:00:00.000Z"));

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* eventSink.write({
        events: threadIds.map((threadId) => nativeThreadCreated(projectId, threadId)),
      });
      const attempts: ThreadId[] = [];
      const failingEventSink = EventSink.EventSinkV2.of({
        ...eventSink,
        commitCommand: Effect.fn("ProjectDeletionTest.failSecondChild")(function* (
          input: Parameters<EventSink.EventSinkV2Shape["commitCommand"]>[0],
        ) {
          attempts.push(input.threadId);
          if (attempts.length === 2) {
            return yield* new EventSink.EventSinkWriteError({
              commandId: input.commandId,
              eventCount: input.events.length,
              cause: new Error("Injected failure for the second child"),
            });
          }
          return yield* eventSink.commitCommand(input);
        }),
      });
      const service = yield* ProjectService.make.pipe(
        Effect.provideService(EventSink.EventSinkV2, failingEventSink),
      );
      const input = { commandId, projectId, force: true };
      const failure = yield* service.delete(input).pipe(Effect.flip);
      assert.instanceOf(failure, ProjectService.ProjectOperationError);
      if (failure._tag !== "ProjectOperationError") return assert.fail("Expected a child failure");
      assert.equal(failure.operation, "delete-thread");
      assert.lengthOf(attempts, 2);
      const firstThreadId = attempts[0] ?? assert.fail("The first child was not attempted");
      const failedThreadId = attempts[1] ?? assert.fail("The second child was not attempted");
      assert.notEqual(firstThreadId, failedThreadId);
      assert.isTrue(Option.isSome(yield* service.getById(projectId)));
      assert.isNotNull((yield* projections.getThreadProjection(firstThreadId)).thread.deletedAt);
      assert.isNull((yield* projections.getThreadProjection(failedThreadId)).thread.deletedAt);

      const readDeletions = sql<{
        readonly sequence: number;
        readonly stream_id: string;
        readonly command_id: string;
        readonly event_type: string;
      }>`
        SELECT sequence, stream_id, command_id, event_type
        FROM orchestration_events
        WHERE event_type IN ('thread.deleted', 'project.deleted')
          AND stream_id IN (${threadIds[0]}, ${threadIds[1]}, ${projectId})
        ORDER BY sequence ASC
      `;
      const readCleanup = sql<{
        readonly effect_id: string;
        readonly thread_id: string;
        readonly command_id: string;
        readonly effect_type: string;
      }>`
        SELECT effect_id, thread_id, command_id, effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id IN (${threadIds[0]}, ${threadIds[1]})
        ORDER BY effect_id ASC
      `;
      const partialEvents = yield* readDeletions;
      const partialCleanup = yield* readCleanup;
      assert.lengthOf(partialEvents, 1);
      assert.equal(partialEvents[0]?.stream_id, firstThreadId);
      assert.equal(partialEvents[0]?.event_type, "thread.deleted");
      assert.deepEqual(
        partialCleanup.map((effect) => [effect.thread_id, effect.effect_type]),
        [
          [firstThreadId, "preview.cleanup"],
          [firstThreadId, "scheduled-tasks.cleanup"],
          [firstThreadId, "terminal.cleanup"],
        ],
      );

      const deletedProject = yield* service.delete(input);
      assert.isNotNull(deletedProject.deletedAt);
      assert.isTrue(Option.isNone(yield* service.getById(projectId)));
      assert.deepEqual(attempts, [firstThreadId, failedThreadId, failedThreadId]);
      for (const threadId of threadIds) {
        assert.isNotNull((yield* projections.getThreadProjection(threadId)).thread.deletedAt);
      }
      const finalEvents = yield* readDeletions;
      assert.deepEqual(
        finalEvents.map((event) => [event.stream_id, event.event_type]),
        [
          [firstThreadId, "thread.deleted"],
          [failedThreadId, "thread.deleted"],
          [projectId, "project.deleted"],
        ],
      );
      assert.deepEqual(finalEvents[0], partialEvents[0]);
      assert.equal(finalEvents[2]?.command_id, commandId);
      const finalCleanup = yield* readCleanup;
      assert.lengthOf(finalCleanup, 6);
      assert.deepEqual(
        finalCleanup.filter((effect) => effect.thread_id === firstThreadId),
        partialCleanup,
      );
      for (const threadId of threadIds) {
        const expectedCommandId = `${commandId}:delete-thread:${threadId}`;
        assert.deepEqual(
          finalCleanup.filter((effect) => effect.thread_id === threadId),
          [
            {
              effect_id: `effect:${expectedCommandId}:preview.cleanup`,
              thread_id: threadId,
              command_id: expectedCommandId,
              effect_type: "preview.cleanup",
            },
            {
              effect_id: `effect:${expectedCommandId}:scheduled-tasks.cleanup`,
              thread_id: threadId,
              command_id: expectedCommandId,
              effect_type: "scheduled-tasks.cleanup",
            },
            {
              effect_id: `effect:${expectedCommandId}:terminal.cleanup`,
              thread_id: threadId,
              command_id: expectedCommandId,
              effect_type: "terminal.cleanup",
            },
          ],
        );
      }
    }).pipe(Effect.provide(layerServices));
  }).pipe(Effect.provide(layerDatabase)),
);

it.effect(
  "hydrates a migrated transcript before deleting its project and cleaning attachments",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:legacy-deletion");
      const threadId = ThreadId.make("thread:legacy-deletion");
      const commandId = CommandId.make("command:legacy-project-delete");
      yield* seedProject(projectId);
      yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json,
        runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id,
        created_at, updated_at, archived_at, deleted_at
      ) VALUES (
        ${threadId}, ${projectId}, 'Legacy thread', '{"instanceId":"codex","model":"gpt-5.4"}',
        'full-access', 'default', NULL, NULL, NULL,
        '2026-01-01T00:00:00.000Z', '2026-01-04T00:00:00.000Z', NULL, NULL
      )
    `;
      yield* sql`
      INSERT INTO projection_thread_messages (
        message_id, thread_id, turn_id, role, text, attachments_json,
        is_streaming, created_at, updated_at
      ) VALUES
        (
          'message:legacy-delete:1', ${threadId}, NULL, 'user', 'First question with screenshot',
          '[{"type":"image","id":"legacy_screenshot","name":"screenshot.png","mimeType":"image/png","sizeBytes":128}]',
          0, '2026-01-01T01:00:00.000Z', '2026-01-01T01:00:00.000Z'
        ),
        (
          'message:legacy-delete:2', ${threadId}, NULL, 'assistant', 'First answer', '[]',
          0, '2026-01-02T01:00:00.000Z', '2026-01-02T01:00:00.000Z'
        ),
        (
          'message:legacy-delete:3', ${threadId}, NULL, 'user', 'Follow-up question', '[]',
          0, '2026-01-03T01:00:00.000Z', '2026-01-03T01:00:00.000Z'
        ),
        (
          'message:legacy-delete:4', ${threadId}, NULL, 'assistant', 'Follow-up answer', '[]',
          0, '2026-01-04T01:00:00.000Z', '2026-01-04T01:00:00.000Z'
        )
    `;
      yield* TestClock.setTime(Date.parse("2026-09-04T12:00:00.000Z"));

      yield* Effect.gen(function* () {
        const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
        const maintenance = yield* ProjectionReplay.ProjectionReplay;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const service = yield* ProjectService.make;
        assert.deepEqual(yield* importer.reconcileShells, {
          importedThreadCount: 1,
          importedMessageCount: 2,
        });
        assert.equal(yield* importer.pendingThreadCount, 1);
        assert.isTrue((yield* maintenance.rebuild).valid);
        const shellProjection = yield* projections.getThreadProjection(threadId);
        assert.deepEqual(
          shellProjection.messages.map((message) => message.id),
          ["message:legacy-delete:3", "message:legacy-delete:4"],
        );
        assert.deepEqual(
          shellProjection.messages.flatMap((message) => message.attachments),
          [],
        );

        const deletedProject = yield* service.delete({ commandId, projectId, force: true });
        assert.isNotNull(deletedProject.deletedAt);
        assert.isTrue(Option.isNone(yield* service.getById(projectId)));
        const projection = yield* projections.getThreadProjection(threadId);
        assert.isNotNull(projection.thread.deletedAt);
        assert.lengthOf(projection.messages, 4);
        assert.equal(yield* importer.pendingThreadCount, 0);
        const rows = yield* sql<{
          readonly v2_deleted_at: string | null;
          readonly project_deleted_at: string | null;
        }>`
        SELECT v2.deleted_at AS v2_deleted_at,
          project.deleted_at AS project_deleted_at
        FROM orchestration_v2_projection_threads AS v2
        JOIN projection_projects AS project ON project.project_id = v2.project_id
        WHERE v2.thread_id = ${threadId}
      `;
        assert.lengthOf(rows, 1);
        assert.isNotNull(rows[0]?.v2_deleted_at);
        assert.isNotNull(rows[0]?.project_deleted_at);
        const legacyEvents = yield* sql`
          SELECT sequence FROM orchestration_events
          WHERE application_event_version = 1 AND stream_id = ${threadId}
        `;
        assert.deepEqual(legacyEvents, []);

        const cleanup = yield* sql<{
          readonly command_id: string;
          readonly payload_json: string;
          readonly status: string;
        }>`
        SELECT command_id, payload_json, status
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId} AND effect_type = 'attachment.cleanup'
      `;
        assert.lengthOf(cleanup, 1);
        assert.equal(cleanup[0]?.command_id, `${commandId}:delete-thread:${threadId}`);
        assert.equal(cleanup[0]?.status, "pending");
        const request = yield* decodeEffectRequest(cleanup[0]?.payload_json);
        assert.deepEqual(request, {
          type: "attachment.cleanup",
          attachmentIds: ["legacy_screenshot"],
        });
      }).pipe(Effect.provide(layerServices));
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect("rejects a child deletion command ID already accepted for an unrelated thread", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:receipt-collision");
    const otherProjectId = ProjectId.make("project:unrelated-receipt");
    const threadId = ThreadId.make("thread:receipt-collision");
    const otherThreadId = ThreadId.make("thread:unrelated-receipt");
    const commandId = CommandId.make("command:collision-project-delete");
    yield* seedProject(projectId);
    yield* seedProject(otherProjectId);

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const service = yield* ProjectService.make;
      yield* eventSink.write({ events: [nativeThreadCreated(projectId, threadId)] });
      const accepted = yield* eventSink.commitCommand({
        commandId: CommandId.make(`${commandId}:delete-thread:${threadId}`),
        commandType: "thread.create",
        threadId: otherThreadId,
        acceptedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
        events: [nativeThreadCreated(otherProjectId, otherThreadId)],
        effects: [],
      });
      assert.equal(accepted.receipt.status, "accepted");

      const failure = yield* service
        .delete({ commandId, projectId, force: true })
        .pipe(Effect.flip);
      assert.instanceOf(failure, ProjectService.ProjectOperationError);
      if (failure._tag !== "ProjectOperationError") return assert.fail("Expected a child failure");
      assert.equal(failure.operation, "delete-thread");
      assert.isTrue(Option.isSome(yield* service.getById(projectId)));
      assert.isNull((yield* projections.getThreadProjection(threadId)).thread.deletedAt);
      assert.isNull((yield* projections.getThreadProjection(otherThreadId)).thread.deletedAt);
      const deletions = yield* sql`
        SELECT sequence FROM orchestration_events
        WHERE event_type IN ('thread.deleted', 'project.deleted')
          AND stream_id IN (${threadId}, ${otherThreadId}, ${projectId})
      `;
      assert.deepEqual(deletions, []);
      const cleanup = yield* sql`
        SELECT effect_id FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId}
      `;
      assert.deepEqual(cleanup, []);
    }).pipe(Effect.provide(layerServices));
  }).pipe(Effect.provide(layerDatabase)),
);

it.effect("deletes a project without force once its imported threads were deleted in V2", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:imported-emptied");
    const threadId = ThreadId.make("thread:imported-emptied");
    yield* seedProject(projectId);
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json,
        runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id,
        created_at, updated_at, archived_at, deleted_at
      ) VALUES (
        ${threadId}, ${projectId}, 'Imported thread', '{"instanceId":"codex","model":"gpt-5.4"}',
        'full-access', 'default', NULL, NULL, NULL,
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL, NULL
      )
    `;
    yield* TestClock.setTime(Date.parse("2026-09-04T12:00:00.000Z"));

    yield* Effect.gen(function* () {
      const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const service = yield* ProjectService.make;
      yield* importer.reconcileShells;
      const early = yield* service
        .delete({ commandId: CommandId.make("command:emptied:early"), projectId })
        .pipe(Effect.flip);
      assert.equal(early._tag, "ProjectNotEmptyError");

      yield* importer.ensureTranscript(threadId);
      const command = {
        type: "thread.delete" as const,
        commandId: CommandId.make("command:emptied:thread-delete"),
        threadId,
      };
      const now = yield* DateTime.now;
      const plan = yield* planThreadDeletion({
        command,
        projection: yield* projections.getThreadRecords(threadId, [
          "runs",
          "attempts",
          "nodes",
          "runtimeRequests",
          "subagents",
          "providerSessions",
        ]),
        attachmentIds: [],
        now,
        idAllocator,
      });
      yield* eventSink.commitCommand({
        commandId: command.commandId,
        commandType: command.type,
        threadId,
        acceptedAt: now,
        events: plan.events,
        effects: plan.effects,
      });
      const legacy = yield* sql<{ readonly deleted_at: string | null }>`
        SELECT deleted_at FROM projection_threads WHERE thread_id = ${threadId}
      `;
      assert.deepEqual(legacy, [{ deleted_at: null }]);

      const deleted = yield* service.delete({
        commandId: CommandId.make("command:emptied:project-delete"),
        projectId,
      });
      assert.isNotNull(deleted.deletedAt);
      assert.isTrue(Option.isNone(yield* service.getById(projectId)));
    }).pipe(Effect.provide(layerServices));
  }).pipe(Effect.provide(layerDatabase)),
);

it.effect.each([
  { policy: "no", worktreeCleanup: undefined },
  { policy: "its off", worktreeCleanup: { mode: "off" } as const },
  { policy: "its legacy", worktreeCleanup: null },
])(
  "clears a deleted project's settings overrides, keeping $policy worktree cleanup policy, so a machine-disabled instance cannot stay alive",
  ({ worktreeCleanup }) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:overrides-cleanup");
      const instanceId = ProviderInstanceId.make("codex_work");
      const contextPolicy = { mode: "off" } as const;
      const contextRescueOrder: ContextRescueOrder = [
        "handoff",
        "shake",
        "snapcompact",
        "soft",
        "promotion",
      ];
      yield* seedProject(projectId);

      yield* Effect.gen(function* () {
        const service = yield* ProjectService.make;
        const serverSettings = yield* ServerSettings.ServerSettingsService;
        const codex = ProviderDriverKind.make("codex");
        yield* serverSettings.updateSettings({
          activePromptsEnabled: true,
          projectContextDefaults: { [projectId]: { contextPolicy, contextRescueOrder } },
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [instanceId]: { enabled: true } },
              defaultAutoPull: true,
              ...(worktreeCleanup === undefined ? {} : { worktreeCleanup }),
            },
          },
        });
        yield* serverSettings.setProjectHarnessPins({
          projectId,
          driver: codex,
          skillNames: ["review"],
          expectedOverride: null,
        });
        assert.equal(
          (yield* serverSettings.getSettings).projectSettingsOverrides[projectId]?.contextPolicy
            ?.mode,
          "off",
        );
        assert.deepEqual(
          (yield* serverSettings.getSettings).projectSettingsOverrides[projectId]
            ?.activePromptSkillsByDriver,
          { [codex]: ["review"] },
        );

        yield* service.delete({
          commandId: CommandId.make("command:overrides-cleanup:project-delete"),
          projectId,
        });

        const entry = (yield* serverSettings.getSettings).projectSettingsOverrides[projectId];
        if (worktreeCleanup === undefined) {
          assert.isUndefined(entry);
        } else {
          assert.deepStrictEqual(entry, { worktreeCleanup, providerInstances: {} });
        }

        const liveProjectId = ProjectId.make("project:still-live");
        const missingProjectId = ProjectId.make("project:missing");
        yield* seedProject(liveProjectId);
        // Older deletions or interrupted best-effort cleanup can leave the original overrides on restart.
        yield* serverSettings.updateSettings({
          projectContextDefaults: {
            [projectId]: { contextPolicy, contextRescueOrder },
            [liveProjectId]: { contextPolicy, contextRescueOrder },
            [missingProjectId]: { contextPolicy, contextRescueOrder },
          },
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [instanceId]: { enabled: true } },
              defaultAutoPull: true,
              ...(worktreeCleanup === undefined ? {} : { worktreeCleanup }),
            },
            [liveProjectId]: { defaultAutoPull: true },
            [missingProjectId]: { worktreeCleanup: { mode: "off" } },
          },
        });
        yield* serverSettings.setProjectHarnessPins({
          projectId: liveProjectId,
          driver: codex,
          skillNames: ["keep-live"],
          expectedOverride: null,
        });
        const restored = yield* serverSettings.getSettings;
        yield* ProjectSettingsOverrideSweep.sweep;
        assert.deepStrictEqual((yield* serverSettings.getSettings).projectSettingsOverrides, {
          [liveProjectId]: restored.projectSettingsOverrides[liveProjectId],
          ...(worktreeCleanup === undefined
            ? {}
            : { [projectId]: { worktreeCleanup, providerInstances: {} } }),
        });
      }).pipe(Effect.provide(layerServices));
    }).pipe(Effect.provide(layerDatabase)),
);
