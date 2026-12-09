// @effect-diagnostics-next-line nodeBuiltinImport:off -- Temporary Git fixture.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Real-worker fixture prepares local directories and leftover stage slots.
import * as NodeFS from "node:fs";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  LibraryComponentId,
  LibraryPackageId,
  LibraryRevisionId,
} from "@t3tools/contracts/library";
import {
  SkillOperationId,
  SkillOperationRequestId,
  SkillOperationTargetIdentity,
  type SkillOperationKind,
} from "@t3tools/contracts/skillOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Tracer from "effect/Tracer";

import * as ServerConfig from "../config.ts";
import { sha256Digest } from "../library/libraryRevision.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as Vcs from "../vcs/VcsProcess.ts";
import { GitSkillExcludes, layer as gitExcludesLayer } from "./GitSkillExcludes.ts";
import { SkillMutationTarget, type ProvedTarget } from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import * as WorkerMain from "./skillMutationWorkerMain.ts";
import * as Journal from "./SkillOperationJournal.ts";
import type { SkillOperationObserver } from "./SkillOperationObservation.ts";
import * as Startup from "./SkillOperationStartup.ts";
import { SkillPlacementId, SkillPlacementStore } from "./SkillPlacementStore.ts";
import { serializeSkillIdentity, type SkillCheckoutWitness } from "./skillCheckoutWitness.ts";
import { makeLinkObserver, makeLinkOrCopyUpdateObserver } from "./skillLink.ts";
import { skillPhysicalRootKey } from "./skillOperationClaims.ts";
import { linkImage, type LinkObservation } from "./skillTreeObservation.ts";
import { encodeSkillTreeArchive } from "./skillTreeArchive.ts";

const SESSION_1 = AuthSessionId.make("session-exec-1");
const TARGET_1 = SkillOperationTargetIdentity.make("environment:.agents/skills:demo");
const DIGEST_1 = "1".repeat(64);

const fakeProof = (leaf = "demo"): ProvedTarget => ({
  rootKind: ".agents/skills",
  boundary: { path: "/fake-root", identity: { dev: 1n, ino: 10n } },
  parents: [
    { path: "/fake-root/.agents", identity: { dev: 1n, ino: 11n } },
    { path: "/fake-root/.agents/skills", identity: { dev: 1n, ino: 12n } },
  ],
  parent: { path: "/fake-root/.agents/skills", identity: { dev: 1n, ino: 12n } },
  leaf,
  entry: { kind: "absent" },
  sourceDefinition: null,
  projectId: null,
  checkoutKey: null,
  git: { kind: "none", reason: "environment" },
  projectWideLink: "unavailable",
  operationClasses: ["filesystem"],
  targetIdentity: TARGET_1,
  observedAt: "obs-1",
});

const defaultClaim = (leafKey: string | null = "demo"): Journal.SkillOperationClaim => ({
  logicalRootKey: "env:neutral",
  physicalRootKey: "dev:1:ino:12:neutral",
  leafKey,
});

const absentReceipt: Journal.SkillStepReceipt = { version: 1, kind: "absent" };

const makeGate = () => {
  const gate = Deferred.makeUnsafe<void>();
  return Effect.addFinalizer(() => Deferred.succeed(gate, undefined).pipe(Effect.asVoid)).pipe(
    Effect.as(gate),
  );
};

// Schedule one normal Effect yield in a chosen fiber. On a fork cut, the child task queues
// normally and only the parent's continuation is held.
const makeProbeScheduler = () => {
  const base = new Scheduler.MixedScheduler();
  const paused = Deferred.makeUnsafe<void>();
  let watchedId: number | undefined;
  let lastRunningId: number | undefined;
  let armAfterDispatch = false;
  let armYield = false;
  let holdNextTask = false;
  let held: (() => void) | undefined;

  const scheduler: Scheduler.Scheduler = {
    executionMode: base.executionMode,
    shouldYield(fiber) {
      lastRunningId = fiber.id;
      if (armYield && (watchedId === undefined || fiber.id === watchedId)) {
        armYield = false;
        holdNextTask = true;
        return true;
      }
      return base.shouldYield(fiber);
    },
    makeDispatcher() {
      const delegate = base.makeDispatcher();
      return {
        flush: () => delegate.flush(),
        scheduleTask(task, priority) {
          if (holdNextTask) {
            holdNextTask = false;
            held = () => delegate.scheduleTask(task, priority);
            Deferred.doneUnsafe(paused, Exit.void);
            return;
          }
          if (armAfterDispatch && watchedId === lastRunningId) {
            armAfterDispatch = false;
            armYield = true;
          }
          delegate.scheduleTask(task, priority);
        },
      };
    },
  };

  return {
    scheduler,
    paused,
    lastRunningFiberId: () => lastRunningId,
    armNextYield: (fiberId?: number) => {
      watchedId = fiberId;
      armYield = true;
    },
    pauseParentAfterFork: Effect.withFiber((fiber) => {
      watchedId = fiber.id;
      armAfterDispatch = true;
      return Effect.void;
    }),
    release: Effect.sync(() => {
      const task = held;
      held = undefined;
      task?.();
    }),
  };
};

const sqlFailure = (msg = "simulated sql failure") =>
  new SqlError.SqlError({ reason: new SqlError.UnknownError({ cause: new Error(msg) }) });

type FakeWorkerOptions = {
  readonly dispatch?: Worker.SkillMutationWorker["Service"]["dispatch"];
  readonly observe?: Worker.SkillMutationWorker["Service"]["observe"];
  readonly observeLink?: Worker.SkillMutationWorker["Service"]["observeLink"];
};

interface StartupHarnessOptions {
  readonly startupInspectors?: Partial<Record<SkillOperationKind, SkillOperationObserver>>;
  readonly config?: {
    readonly startupInspectors?: Partial<Record<SkillOperationKind, SkillOperationObserver>>;
  };
  readonly worker?: FakeWorkerOptions;
  readonly wrapJournal?: (
    real: Journal.SkillOperationJournal["Service"],
  ) => Journal.SkillOperationJournal["Service"];
}

const makeStartupHarness = Effect.fn("SkillOperationStartup.testHarness")(function* (
  options: StartupHarnessOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-startup-" }),
  );
  const baseDir = path.join(root, "t3");
  const dbPath = path.join(root, "statev2.sqlite");

  const defaultDispatch: Worker.SkillMutationWorker["Service"]["dispatch"] = (job) => {
    if (job.op === "listLeftovers") return Effect.succeed([]);
    if (job.op === "observe") return Effect.succeed({ kind: "absent" });
    return Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" }));
  };
  const dispatchFake: Worker.SkillMutationWorker["Service"]["dispatch"] = (job) =>
    options.worker?.dispatch ? options.worker.dispatch(job) : defaultDispatch(job);
  const unsupported = () =>
    Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" }));
  const fakeWorkerLayer = Layer.succeed(
    Worker.SkillMutationWorker,
    Worker.SkillMutationWorker.of({
      createParkParent: unsupported,
      moveParkTree: unsupported,
      observeParkParent: unsupported,
      observeParkEndpoints: unsupported,
      prepareCopy: unsupported,
      publishCopy: unsupported,
      captureTree: unsupported,
      publishArchive: () =>
        Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" })),
      placeLink: unsupported,
      replaceLink: unsupported,
      removeLink: unsupported,
      observeLink: options.worker?.observeLink ?? unsupported,
      verifyArchive: (archive) =>
        dispatchFake({ op: "verifyArchive", archive }) as ReturnType<
          Worker.SkillMutationWorker["Service"]["verifyArchive"]
        >,
      observe: (...args) => {
        if (options.worker?.observe) return options.worker.observe(...args);
        const [proof, slot] = args;
        const job: WorkerMain.SkillMutationWorkerJob =
          "rootKind" in proof
            ? slot
              ? { op: "observe", proof, slot }
              : { op: "observe", proof }
            : { op: "observe", proof, slot: slot as WorkerMain.WorkerRootSlot };
        return defaultDispatch(job) as Effect.Effect<
          Effect.Success<ReturnType<Worker.SkillMutationWorker["Service"]["observe"]>>,
          Worker.SkillMutationWorkerError
        >;
      },
      observeEntries: () =>
        Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" })),
      quarantine: (proof, expected, operationId) =>
        dispatchFake({ op: "quarantine", proof, expected, operationId }) as ReturnType<
          Worker.SkillMutationWorker["Service"]["quarantine"]
        >,
      restore: (proof, expected, operationId, quarantined) =>
        dispatchFake({ op: "restore", proof, expected, operationId, quarantined }) as ReturnType<
          Worker.SkillMutationWorker["Service"]["restore"]
        >,
      createSetupParent: (proof, expected) =>
        dispatchFake({ op: "createSetupParent", proof, expected }) as ReturnType<
          Worker.SkillMutationWorker["Service"]["createSetupParent"]
        >,
      createSetupClaudeParent: (proof, expected) =>
        dispatchFake({ op: "createSetupClaudeParent", proof, expected }) as ReturnType<
          Worker.SkillMutationWorker["Service"]["createSetupClaudeParent"]
        >,
      createSetupClaudeAlias: (proof, expected, claudeParent) =>
        dispatchFake({
          op: "createSetupClaudeAlias",
          proof,
          expected,
          claudeParent,
        }) as ReturnType<Worker.SkillMutationWorker["Service"]["createSetupClaudeAlias"]>,
      removeSetupClaudeAlias: (proof, claudeParent, expected) =>
        dispatchFake({
          op: "removeSetupClaudeAlias",
          proof,
          claudeParent,
          expected,
        }) as ReturnType<Worker.SkillMutationWorker["Service"]["removeSetupClaudeAlias"]>,
      removeSetupDirectory: (proof, target, expected) =>
        dispatchFake({ op: "removeSetupDirectory", proof, target, expected }) as ReturnType<
          Worker.SkillMutationWorker["Service"]["removeSetupDirectory"]
        >,
      observeSetup: (proof, opts) =>
        dispatchFake(
          opts?.includeClaude === undefined
            ? { op: "observeSetup", proof }
            : { op: "observeSetup", proof, includeClaude: opts.includeClaude },
        ) as ReturnType<Worker.SkillMutationWorker["Service"]["observeSetup"]>,
      dispatch: dispatchFake,
    }),
  );

  const sqlLayer = Layer.effectDiscard(runMigrations()).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath })),
  );
  const baseDeps = Layer.mergeAll(
    sqlLayer,
    ServerConfig.layerTest(root, baseDir),
    PlatformNodeCrypto.layer,
  ).pipe(Layer.provideMerge(NodeServices.layer));
  const journalLayer = options.wrapJournal
    ? Layer.effect(
        Journal.SkillOperationJournal,
        Effect.map(Journal.SkillOperationJournal, options.wrapJournal),
      ).pipe(Layer.provide(Journal.layer))
    : Journal.layer;

  const fullLayer = Startup.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        journalLayer,
        SkillPlacementStore.layer,
        fakeWorkerLayer,
        Layer.succeed(
          Startup.SkillOperationExecutorConfig,
          options.config ??
            (options.startupInspectors ? { startupInspectors: options.startupInspectors } : {}),
        ),
      ),
    ),
    Layer.provideMerge(baseDeps),
  );

  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  const ctx = yield* Layer.buildWithScope(fullLayer, scope);
  return {
    root,
    baseDir,
    sql: ctx.mapUnsafe.get(SqlClient.SqlClient.key) as SqlClient.SqlClient,
    store: ctx.mapUnsafe.get(SkillPlacementStore.key) as SkillPlacementStore["Service"],
    worker: ctx.mapUnsafe.get(
      Worker.SkillMutationWorker.key,
    ) as Worker.SkillMutationWorker["Service"],
    journal: ctx.mapUnsafe.get(
      Journal.SkillOperationJournal.key,
    ) as Journal.SkillOperationJournal["Service"],
    startup: ctx.mapUnsafe.get(
      Startup.SkillOperationStartup.key,
    ) as Startup.SkillOperationStartup["Service"],
  };
});

const runLayer = Layer.merge(NodeServices.layer, PlatformNodeCrypto.layer);

const linkStartupCases = [
  { name: "install", action: "install-link", seen: "planned", status: "applied" },
  { name: "preimage", action: "install-link", seen: "absent", status: "conflict" },
  {
    name: "swap before exchange",
    action: "update-link",
    seen: "previous",
    slot: "swap",
    status: "conflict",
  },
  {
    name: "swap after exchange",
    action: "update-link",
    seen: "planned",
    slot: "swap",
    status: "applied",
  },
  { name: "relink", action: "relink", seen: "planned", status: "applied" },
  { name: "remove", action: "unlink", seen: "absent", status: "applied" },
  { name: "legacy remove", action: "unlink", seen: "absent", legacy: true, status: "applied" },
  { name: "foreign directory", action: "install-link", seen: "directory", status: "conflict" },
  { name: "wrong literal", action: "install-link", seen: "previous", status: "conflict" },
  {
    name: "outside materialized root",
    action: "install-link",
    seen: "planned",
    outside: true,
    status: "conflict",
  },
  { name: "unreadable disk", action: "install-link", seen: "unreadable", status: "conflict" },
  {
    name: "non-swap leftover",
    action: "update-link",
    seen: "planned",
    slot: "stage",
    status: "conflict",
  },
  {
    name: "vacancy failure",
    action: "install-link",
    seen: "planned",
    stale: true,
    status: "conflict",
  },
  { name: "CAS failure", action: "update-link", seen: "planned", stale: true, status: "conflict" },
  {
    name: "SQL-only unlink",
    action: "unlink",
    seen: "directory",
    metadata: true,
    status: "conflict",
  },
  {
    name: "pending Undo Forget",
    action: "undo-forget",
    seen: "absent",
    metadata: true,
    status: "conflict",
  },
  {
    name: "unmarked Copy update",
    action: "update-link",
    seen: "planned",
    copy: true,
    status: "repair-required",
  },
] as const satisfies readonly {
  name: string;
  action: "install-link" | "update-link" | "relink" | "unlink" | "undo-forget";
  seen: "planned" | "previous" | "absent" | "directory" | "unreadable";
  slot?: "swap" | "stage";
  status: "applied" | "conflict" | "repair-required";
  copy?: true;
  outside?: boolean;
  stale?: boolean;
  metadata?: boolean;
  legacy?: boolean;
}[];

describe("Link startup settlement", () => {
  it.live("keeps a shared Git exclude rule when settling an interrupted Unlink", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const arch = yield* HostProcess.Architecture;
      if (!WorkerMain.isSupportedWorkerHost(platform, arch)) return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const observers: NonNullable<Startup.SkillOperationStartupInspectors> = {};
      const h = yield* makeStartupHarness({
        startupInspectors: observers,
        worker: {
          observeLink: (proof) =>
            fs.exists(path.join(proof.parent.path, proof.leaf)).pipe(
              Effect.orDie,
              Effect.flatMap((exists) =>
                exists
                  ? Effect.fail(new Worker.SkillMutationWorkerError({ reason: "io" }))
                  : Effect.succeed({ kind: "absent" as const }),
              ),
            ),
        },
      });
      const repo = path.join(h.root, "repo");
      const other = path.join(h.root, "worktree");
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync(
          "git",
          [
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "user.name=Startup Test",
            "-c",
            "user.email=startup@example.test",
            ...args,
          ],
          {
            cwd: repo,
            env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
          },
        );
      yield* fs.makeDirectory(repo);
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "root");
      git("worktree", "add", "-qd", other);
      const dir = (file: string) => {
        const { dev, ino } = NodeFS.lstatSync(file, { bigint: true });
        return { path: file, identity: { dev, ino } };
      };
      const leaf = "demo";
      const primary = ProjectId.make("unlink-primary");
      const secondary = ProjectId.make("unlink-secondary");
      const commonDir = dir(path.join(repo, ".git"));
      const gitDir = dir(path.join(commonDir.path, "worktrees", "worktree"));
      const literal = path.join(h.baseDir, "library/materialized/v1/demo");
      const environmentId = EnvironmentId.make("env-startup");
      const revision = {
        packageId: LibraryPackageId.make("test-package"),
        revisionId: LibraryRevisionId.make(sha256Digest("revision")),
        componentId: LibraryComponentId.make("demo"),
        treeDigest: sha256Digest("tree"),
      };
      const seedLink = Effect.fn("SkillOperationStartup.seedSharedLink")(function* (
        checkout: string,
        projectId: ProjectId,
        metadata: typeof gitDir,
        id: string,
      ) {
        yield* h.sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
          VALUES (${projectId}, ${projectId}, ${checkout}, '[]', '2026-01-01', '2026-01-01')`;
        const agents = path.join(checkout, ".agents");
        const skills = path.join(agents, "skills");
        yield* fs.makeDirectory(skills, { recursive: true });
        const boundary = dir(checkout);
        const parents = [dir(agents), dir(skills)];
        const witness = {
          version: 1,
          requested: { kind: "registered", projectId },
          scope: "registered",
          projectId,
          checkoutKey: null,
          workspaceRoot: checkout,
          rootKind: ".agents/skills",
          boundaryPath: checkout,
          boundaryIdentity: serializeSkillIdentity(boundary.identity),
          parentIdentities: parents.map(({ identity }) => serializeSkillIdentity(identity)),
          git: {
            kind: "owned",
            commonDirPath: commonDir.path,
            gitDirPath: metadata.path,
            commonDirIdentity: serializeSkillIdentity(commonDir.identity),
            gitDirIdentity: serializeSkillIdentity(metadata.identity),
          },
        } as const satisfies SkillCheckoutWitness;
        const entry = path.join(skills, leaf);
        yield* fs.symlink(literal, entry);
        const { dev, ino } = NodeFS.lstatSync(entry, { bigint: true });
        const before = { kind: "link", target: literal, identity: { dev, ino } } as const;
        const placementId = SkillPlacementId.make(id.repeat(32));
        yield* h.store.insertLinkPlacement(
          {
            ...revision,
            placementId,
            scopeKind: "project",
            projectId,
            rootKind: witness.rootKind,
            leaf,
            ownedRootId: skillPhysicalRootKey({
              rootFamily: "neutral",
              boundaryIdentity: boundary.identity,
            }),
            realizationCheckoutKey: "environment",
            checkoutLocator: witness,
            literalTarget: literal,
            materializedTreeDigest: revision.treeDigest,
            requiresClaudeAlias: true,
          },
          before.identity,
          null,
        );
        const proof = {
          ...fakeProof(leaf),
          boundary,
          parents,
          parent: parents[1]!,
          projectId,
          checkoutWitness: witness,
          git: { kind: "owned", gitDir: metadata, commonDir },
        } as const satisfies ProvedTarget;
        return { entry, placementId, witness, before, proof };
      });
      const first = yield* seedLink(repo, primary, commonDir, "a");
      const second = yield* seedLink(other, secondary, gitDir, "b");
      const excludes = yield* GitSkillExcludes.pipe(
        Effect.provide(gitExcludesLayer.pipe(Layer.provide(Vcs.layer))),
      );
      const guard = { target: first.proof, environmentId };
      const synced = yield* excludes.sync({
        ...guard,
        rules: { managedLinkLeaves: [leaf], slotsInUse: true },
        verifyPaths: [".agents/skills/demo"],
      });
      assert.strictEqual(synced.status, "effective");
      let writtenRuleStatus: string | undefined;
      const targets = yield* SkillMutationTarget.pipe(
        Effect.provide(
          Layer.mock(SkillMutationTarget)({
            proveDestinationRecovery: () => Effect.succeed(first.proof),
            proveLinkPreflight: () => assert.fail("Unexpected Link preflight during recovery"),
            sameParkMove: () => assert.fail("Unexpected park proof during recovery"),
            sameTarget: () => assert.fail("Unexpected live target comparison during recovery"),
          }),
        ),
      );
      observers.unlink = makeLinkObserver({
        ...h,
        path,
        stateDir: h.baseDir,
        targets,
        excludes: {
          ...excludes,
          sync: (input) =>
            excludes.sync(input).pipe(
              Effect.tap((result) =>
                Effect.sync(() => {
                  writtenRuleStatus = result.status;
                }),
              ),
            ),
        },
        placementStore: h.store,
      });
      const { operation } = yield* h.journal.reserve(
        {
          issuerSessionId: SESSION_1,
          requestId: SkillOperationRequestId.make("startup-keep-link-rule"),
          targetIdentity: first.proof.targetIdentity,
          kind: "unlink",
          preconditionDigest: DIGEST_1,
          plan: {
            executorVersion: 1,
            reviewIdDigest: sha256Digest("review"),
            direction: "forward",
            operationClass: "filesystem",
            action: "unlink",
            plan: {
              version: 1,
              mode: "link",
              action: "unlink",
              environmentId,
              placementId: first.placementId,
              expectedRowVersion: 1,
              leaf,
              witness: first.witness,
              revision,
              plannedLiteral: literal,
              before: { ...first.before, identity: serializeSkillIdentity(first.before.identity) },
            },
          },
          steps: [{ preimage: linkImage(first.before), postimage: "absent", undo: null }],
        },
        { projectId: primary, claims: [defaultClaim()], checkLive: Effect.succeed(true) },
      );
      yield* fs.remove(first.entry);
      const report = yield* h.startup.classifyOnStart();
      assert.deepStrictEqual(report.outcomes, [{ opId: operation.opId, status: "applied" }]);
      const settled = yield* h.journal.findByRequest(SESSION_1, operation.requestId);
      assert.strictEqual(settled?.finishDetails?.targets[0]?.reason, "ignore-rule-kept");
      assert.strictEqual(writtenRuleStatus, "effective");
      assert.include(
        yield* fs.readFileString(path.join(commonDir.path, "info/exclude")),
        "/.agents/skills/demo",
      );
      assert.strictEqual(yield* fs.readLink(second.entry), literal);
      const placement = Option.getOrThrow(yield* h.store.findPlacementById(first.placementId));
      assert.strictEqual(placement.placement.intent, "unlinked");
    }).pipe(Effect.provide(runLayer)),
  );

  it.effect.each(linkStartupCases)("$name", (testCase) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const proof = { ...fakeProof(), rootKind: ".agents/skills" as const };
      const identity = { dev: 1n, ino: 42n };
      const beforeIdentity = { dev: 1n, ino: 41n };
      const root = "/t3-state";
      const previous = path.join(root, "library/materialized/v1/previous");
      const literal =
        "outside" in testCase
          ? "/foreign/materialized/link"
          : path.join(root, "library/materialized/v1/planned");
      const witness = {
        version: 1,
        requested: { kind: "environment" },
        scope: "environment",
        projectId: null,
        checkoutKey: null,
        workspaceRoot: null,
        rootKind: proof.rootKind,
        boundaryPath: proof.boundary.path,
        boundaryIdentity: serializeSkillIdentity(proof.boundary.identity),
        parentIdentities: proof.parents.map(({ identity }) => serializeSkillIdentity(identity)),
        git: { kind: "none", reason: "environment" },
      } as const satisfies SkillCheckoutWitness;
      const images = {
        absent: { kind: "absent" },
        directory: { kind: "directory", identity: { dev: 1n, ino: 43n } },
        planned: { kind: "link", target: literal, identity },
        previous: { kind: "link", target: previous, identity: beforeIdentity },
      } as const satisfies Record<string, LinkObservation>;
      const { action, seen, status } = testCase;
      const install = action === "install-link";
      const metadata = "metadata" in testCase;
      const before = install || action === "relink" || metadata ? images.absent : images.previous;
      let observedCopy = false;
      const copy: SkillOperationObserver = {
        proveTargets: () => Effect.succeed([proof]),
        observeSteps: () =>
          Effect.sync(() => {
            observedCopy = true;
            return ["post"];
          }),
      };
      const startupInspectors: NonNullable<Startup.SkillOperationStartupInspectors> = {};
      let opId: SkillOperationId;
      const h = yield* makeStartupHarness({
        startupInspectors,
        worker: {
          dispatch: () =>
            Effect.sync(() =>
              "slot" in testCase ? [{ kind: testCase.slot, operationId: opId }] : [],
            ),
          observeLink: () =>
            seen === "unreadable"
              ? Effect.fail(new Worker.SkillMutationWorkerError({ reason: "io" }))
              : Effect.succeed(images[seen]),
        },
      });
      const link = yield* Effect.gen(function* () {
        return makeLinkObserver({
          sql: h.sql,
          placementStore: h.store,
          worker: h.worker,
          stateDir: root,
          path,
          targets: yield* SkillMutationTarget,
          excludes: yield* GitSkillExcludes,
        });
      }).pipe(
        Effect.provide(
          Layer.merge(
            Layer.mock(SkillMutationTarget)({
              proveDestinationRecovery: () =>
                Effect.succeed({ ...proof, checkoutWitness: witness }),
              proveLinkPreflight: () => assert.fail("Unexpected Link preflight during recovery"),
              sameParkMove: () => assert.fail("Unexpected park proof during recovery"),
              sameTarget: () => assert.fail("Unexpected live target comparison during recovery"),
            }),
            Layer.mock(GitSkillExcludes)({}),
          ),
        ),
      );
      const kind =
        action === "update-link" ? "update" : action === "undo-forget" ? "forget" : action;
      startupInspectors[kind] = kind === "update" ? makeLinkOrCopyUpdateObserver(copy, link) : link;
      const placementId = SkillPlacementId.make("b".repeat(32));
      const firstRevision = {
        packageId: LibraryPackageId.make("test-package"),
        revisionId: LibraryRevisionId.make(sha256Digest("old")),
        componentId: LibraryComponentId.make("demo"),
        treeDigest: sha256Digest("old tree"),
      };
      const revision =
        action === "unlink" || action === "relink"
          ? firstRevision
          : { ...firstRevision, revisionId: LibraryRevisionId.make(sha256Digest("new")) };
      if (action !== "undo-forget" && (!install || "stale" in testCase)) {
        yield* h.store.insertLinkPlacement(
          {
            ...firstRevision,
            materializedTreeDigest: firstRevision.treeDigest,
            placementId,
            scopeKind: "environment",
            projectId: null,
            rootKind: witness.rootKind,
            leaf: proof.leaf,
            ownedRootId: skillPhysicalRootKey({
              rootFamily: "neutral",
              boundaryIdentity: proof.boundary.identity,
            }),
            realizationCheckoutKey: "environment",
            checkoutLocator: witness,
            literalTarget: previous,
            requiresClaudeAlias: false,
          },
          beforeIdentity,
          null,
        );
      }
      if (action === "relink") {
        yield* h.store.transitionLinkPlacementCas(
          { placementId, expectedRowVersion: 1, lastOperationId: null },
          { kind: "off" },
        );
      }
      const copyPlan = "copy" in testCase;
      const { operation } = yield* h.journal.reserve(
        {
          issuerSessionId: SESSION_1,
          requestId: SkillOperationRequestId.make("link-startup"),
          targetIdentity: TARGET_1,
          kind,
          preconditionDigest: DIGEST_1,
          plan: {
            executorVersion: 1,
            reviewIdDigest: `sha256:${"a".repeat(64)}`,
            direction: action === "undo-forget" ? "undo" : "forward",
            operationClass: "filesystem",
            action: copyPlan ? "update-copy" : action,
            plan: copyPlan
              ? { mode: "update-copy" }
              : {
                  version: 1,
                  mode: "link",
                  action,
                  placementId,
                  leaf: proof.leaf,
                  witness,
                  ...(!("legacy" in testCase) && {
                    environmentId: EnvironmentId.make("env-startup"),
                  }),
                  expectedRowVersion: install
                    ? 0
                    : action === "relink" || "stale" in testCase
                      ? 2
                      : 1,
                  revision,
                  plannedLiteral: literal,
                  before:
                    before.kind === "link"
                      ? { ...before, identity: serializeSkillIdentity(before.identity) }
                      : before,
                },
          },
          steps: [
            {
              preimage: linkImage(before),
              postimage: copyPlan
                ? "post"
                : metadata
                  ? "recorded-link-metadata"
                  : linkImage(action === "unlink" ? images.absent : images.planned),
              undo: null,
            },
          ],
        },
        { projectId: null, claims: [defaultClaim()], checkLive: Effect.succeed(true) },
      );
      opId = operation.opId;
      const report = yield* h.startup.classifyOnStart();
      assert.deepStrictEqual(report.outcomes, [{ opId, status }]);
      assert.strictEqual(observedCopy, copyPlan);
      const settled = yield* h.journal.findByRequest(SESSION_1, operation.requestId);
      assert.strictEqual(settled?.steps[0]?.state, status === "applied" ? "done" : "pending");
      const claims = yield* h.sql`SELECT op_id FROM skill_operation_claims WHERE op_id = ${opId}`;
      assert.lengthOf(claims, copyPlan ? 1 : 0);
      const row = Option.getOrUndefined(yield* h.store.findPlacementById(placementId));
      if (status === "applied") {
        assert.strictEqual(row?.placement.lastOperationId, opId);
        assert.strictEqual(row?.placement.revisionId, revision.revisionId);
        if (action === "unlink") {
          assert.strictEqual(row?.placement.intent, "unlinked");
          assert.strictEqual(row?.realizations[0]?.observedState, "missing");
          if ("legacy" in testCase)
            assert.strictEqual(settled?.finishDetails?.targets[0]?.reason, "ignore-rule-kept");
        } else {
          assert.strictEqual(row?.placement.intent, "active");
          assert.strictEqual(row?.realizations[0]?.literalTarget, literal);
          assert.deepStrictEqual(row?.realizations[0]?.entryIdentity, identity);
        }
      } else {
        assert.strictEqual(row?.placement.lastOperationId ?? null, null);
        assert.strictEqual(row?.realizations[0]?.literalTarget, row ? previous : undefined);
      }
    }).pipe(Effect.provide(runLayer)),
  );
});

describe("SkillOperationStartup", () => {
  it.effect(
    "runs startup classification once, spawns no worker on empty startup (even on unsupported host), checks leftovers first, rejects pending postimages, normalizes continuable without replay, and handles unavailable worker/storage",
    () =>
      Effect.gen(function* () {
        // 1. Empty startup on unsupported host (win32 / ia32) spawns no worker and settles ready.
        const workerEvents: Array<Worker.SkillMutationWorkerEvent> = [];
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "t3-exec-empty-win-" }),
          );
          const sqlLayer = Layer.effectDiscard(runMigrations()).pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          );
          const layer = Startup.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Journal.layer,
                Worker.layer,
                Layer.succeed(Worker.SkillMutationWorkerConfig, {
                  onEvent: (ev) => workerEvents.push(ev),
                }),
                Layer.succeed(HostProcess.Platform, "win32"),
                Layer.succeed(HostProcess.Architecture, "ia32"),
                Layer.succeed(HostProcess.ExecutablePath, process.execPath),
                Layer.succeed(HostProcess.IsExecutable, false),
              ),
            ),
            Layer.provideMerge(
              Layer.mergeAll(
                sqlLayer,
                ServerConfig.layerTest(root, path.join(root, "t3")),
                PlatformNodeCrypto.layer,
              ).pipe(Layer.provideMerge(NodeServices.layer)),
            ),
          );
          yield* Effect.gen(function* () {
            const startup = yield* Startup.SkillOperationStartup;
            const rep = yield* startup.classifyOnStart();
            assert.deepStrictEqual(rep, { readiness: "ready", outcomes: [] });
            assert.strictEqual(yield* startup.current, "ready");
            assert.strictEqual(yield* startup.awaitReady, "ready");
          }).pipe(Effect.provide(layer));
        });
        assert.lengthOf(workerEvents, 0);

        // 2. Startup classification matrix + once-only guarantee.
        const observedByOp = new Map<string, ReadonlyArray<string | null>>();
        const leftoversByOp = new Map<
          string,
          ReadonlyArray<{ operationId: SkillOperationId; kind: "stage" }>
        >();
        const failLeftoversFor = new Set<string>();
        const safePartialOps = new Set<string>();
        const observeStepsCalls = new Map<string, number>();
        let classifyCalls = 0;

        const h = yield* makeStartupHarness({
          worker: {
            dispatch: (job) => {
              if (job.op !== "listLeftovers")
                return Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" }));
              const tag = "leaf" in job.proof ? job.proof.leaf : "setup";
              if (failLeftoversFor.has(tag))
                return Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" }));
              return Effect.succeed(leftoversByOp.get(tag) ?? []);
            },
          },
          wrapJournal: (real) => ({
            ...real,
            classifyOnStart: (obs) => {
              classifyCalls += 1;
              return real.classifyOnStart(obs);
            },
          }),
          startupInspectors: {
            setup: {
              proveTargets: (op) => Effect.succeed([fakeProof(op.opId)]),
              observeSteps: (op) =>
                Effect.sync(() => {
                  observeStepsCalls.set(op.opId, (observeStepsCalls.get(op.opId) ?? 0) + 1);
                  return observedByOp.get(op.opId) ?? null;
                }),
              isSafePartialPrefix: (op) => safePartialOps.has(op.opId),
            },
          },
        });

        const seedPending = (
          req: string,
          steps: ReadonlyArray<{ preimage: string; postimage: string; undo: Uint8Array | null }>,
          related?: { readonly opId: SkillOperationId; readonly purpose: "undo" | "repair" },
        ) =>
          h.journal.reserve(
            {
              issuerSessionId: SESSION_1,
              requestId: SkillOperationRequestId.make(req),
              targetIdentity: SkillOperationTargetIdentity.make(
                `environment:.agents/skills:${req}`,
              ),
              kind: "setup",
              preconditionDigest: DIGEST_1,
              plan: {
                executorVersion: 1,
                reviewIdDigest: `sha256:${"a".repeat(64)}`,
                direction: related?.purpose ?? "forward",
                operationClass: "filesystem",
                action: "setup",
                plan: { req },
              },
              steps,
            },
            {
              projectId: null,
              claims: [defaultClaim(req)],
              ...(related ? { related } : {}),
              checkLive: Effect.succeed(true),
            },
          );

        // (a) Pending with matching preimage -> conflict.
        const opPre = (yield* seedPending("start-pre", [
          { preimage: "pre-0", postimage: "post-0", undo: null },
        ])).operation;
        observedByOp.set(opPre.opId, ["pre-0"]);

        // (b) Pending matching ONLY postimage (journal's visiblePrefix alone would allow continuable!) -> repair-required!
        const opPost = (yield* seedPending("start-post", [
          { preimage: "pre-0", postimage: "post-0", undo: null },
        ])).operation;
        observedByOp.set(opPost.opId, ["post-0"]);

        // (c) Attributed leftover -> listLeftovers runs FIRST, observeSteps NEVER called -> repair-required!
        const opLeftover = (yield* seedPending("start-leftover", [
          { preimage: "pre-0", postimage: "post-0", undo: null },
        ])).operation;
        leftoversByOp.set(opLeftover.opId, [{ operationId: opLeftover.opId, kind: "stage" }]);
        observedByOp.set(opLeftover.opId, ["pre-0"]);

        // (d) Unavailable worker during listLeftovers -> repair-required, latch STILL settles ready!
        const opUnavail = (yield* seedPending("start-unavail", [
          { preimage: "pre-0", postimage: "post-0", undo: null },
        ])).operation;
        failLeftoversFor.add(opUnavail.opId);

        // (e) Continuable with safe marked prefix (step 0 done, step 1 pending matching preimage) -> partial (NO replay!).
        const opPartial = (yield* seedPending("start-partial", [
          { preimage: "pre-0", postimage: "post-0", undo: null },
          { preimage: "pre-1", postimage: "post-1", undo: null },
        ])).operation;
        yield* h.journal.markStepDone(opPartial.opId, 0, absentReceipt);
        observedByOp.set(opPartial.opId, ["post-0", "pre-1"]);
        safePartialOps.add(opPartial.opId);

        // (f) Continuable with unsafe marked prefix -> repair-required (NO replay!).
        const opUnsafePartial = (yield* seedPending("start-unsafe", [
          { preimage: "pre-0", postimage: "post-0", undo: null },
          { preimage: "pre-1", postimage: "post-1", undo: null },
        ])).operation;
        yield* h.journal.markStepDone(opUnsafePartial.opId, 0, absentReceipt);
        observedByOp.set(opUnsafePartial.opId, ["post-0", "pre-1"]);

        // (g) Continuable with corrupted/missing undo evidence -> repair-required, latch STILL settles ready!
        const opBadUndo = (yield* seedPending("start-bad-undo", [
          {
            preimage: "pre-0",
            postimage: "post-0",
            undo: new TextEncoder().encode("will-corrupt"),
          },
          { preimage: "pre-1", postimage: "post-1", undo: null },
        ])).operation;
        yield* h.journal.markStepDone(opBadUndo.opId, 0, absentReceipt);
        observedByOp.set(opBadUndo.opId, ["post-0", "pre-1"]);
        safePartialOps.add(opBadUndo.opId);
        // Remove private undo archive on disk so verifyUndo fails on startup.
        const pathSvc = yield* Path.Path;
        const fsSvc = yield* FileSystem.FileSystem;
        yield* fsSvc.remove(
          pathSvc.join(h.baseDir, "userdata", "library", "undo", "v1", opBadUndo.opId, "0.bin"),
        );

        // (h) Continuable complete Undo op (crashed after final markStepDone, before finish + recordUndo) -> applied + recordUndo!
        const opSource = (yield* seedPending("start-undo-src", [
          { preimage: "pre-0", postimage: "post-0", undo: null },
        ])).operation;
        yield* h.journal.markStepDone(opSource.opId, 0, absentReceipt);
        yield* h.journal.finish(opSource.opId, "applied");
        const opUndoComplete = (yield* seedPending(
          "start-undo-done",
          [{ preimage: "u-pre-0", postimage: "u-post-0", undo: null }],
          { opId: opSource.opId, purpose: "undo" },
        )).operation;
        yield* h.journal.markStepDone(opUndoComplete.opId, 0, absentReceipt);
        observedByOp.set(opUndoComplete.opId, ["u-post-0"]);

        // Run classifyOnStart concurrently twice + sequentially once -> journal.classifyOnStart runs ONCE!
        const [repA, repB] = yield* Effect.all(
          [h.startup.classifyOnStart(), h.startup.classifyOnStart()],
          { concurrency: "unbounded" },
        );
        const repC = yield* h.startup.classifyOnStart();
        assert.strictEqual(classifyCalls, 1);
        assert.strictEqual(repA.readiness, "ready");
        assert.deepStrictEqual(repB, repA);
        assert.deepStrictEqual(repC, repA);
        assert.strictEqual(yield* h.startup.awaitReady, "ready");

        const byId = new Map(repA.outcomes.map((o) => [o.opId, o.status]));
        assert.strictEqual(byId.get(opPre.opId), "conflict");
        assert.strictEqual(byId.get(opPost.opId), "repair-required");
        assert.strictEqual(byId.get(opLeftover.opId), "repair-required");
        assert.strictEqual(observeStepsCalls.get(opLeftover.opId) ?? 0, 0);
        assert.strictEqual(byId.get(opUnavail.opId), "repair-required");
        assert.strictEqual(byId.get(opPartial.opId), "partial");
        assert.strictEqual(byId.get(opUnsafePartial.opId), "repair-required");
        assert.strictEqual(byId.get(opBadUndo.opId), "repair-required");
        assert.strictEqual(byId.get(opUndoComplete.opId), "applied");

        const srcAfter = yield* h.journal.findById(opSource.opId, { includePaths: false });
        assert.strictEqual(srcAfter?.undoneByOpId, opUndoComplete.opId);

        // 3. Storage failure during classifyOnStart settles latch unavailable and preserves rows/claims/inverses.
        let failClassifySql = false;
        const hErr = yield* makeStartupHarness({
          wrapJournal: (real) => ({
            ...real,
            classifyOnStart: (obs) =>
              failClassifySql
                ? Effect.fail(sqlFailure("startup storage failure"))
                : real.classifyOnStart(obs),
          }),
        });
        const opKept = (yield* hErr.journal.reserve(
          {
            issuerSessionId: SESSION_1,
            requestId: SkillOperationRequestId.make("req-start-sql-err"),
            targetIdentity: TARGET_1,
            kind: "setup",
            preconditionDigest: DIGEST_1,
            plan: { kept: true },
            steps: [
              {
                preimage: "pre-0",
                postimage: "post-0",
                undo: new TextEncoder().encode("kept-undo"),
              },
            ],
          },
          { projectId: null, claims: [defaultClaim("kept")], checkLive: Effect.succeed(true) },
        )).operation;
        failClassifySql = true;
        const errRep = yield* hErr.startup.classifyOnStart();
        assert.deepStrictEqual(errRep, { readiness: "unavailable", outcomes: [] });
        assert.strictEqual(yield* hErr.startup.current, "unavailable");
        assert.strictEqual(yield* hErr.startup.awaitReady, "unavailable");
        const keptRow = yield* hErr.journal.findByRequest(
          SESSION_1,
          SkillOperationRequestId.make("req-start-sql-err"),
        );
        assert.strictEqual(keptRow?.status, "pending");
        const keptClaims = yield* hErr.sql<{ count: number }>`
          SELECT COUNT(*) AS count FROM skill_operation_claims WHERE op_id = ${opKept.opId}
        `;
        assert.strictEqual(keptClaims[0]?.count, 1);
        const keptUndo = yield* hErr.journal.readUndo(opKept.opId, "filesystem", "continuation");
        assert.strictEqual(new TextDecoder().decode(keptUndo.preimages[0]!), "kept-undo");
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "does not strand the once-only startup latch if the first starter is interrupted at handoff",
    () =>
      Effect.gen(function* () {
        const cut1 = makeProbeScheduler();
        let starterId1: number | undefined;
        let getterFired1 = false;
        let getterOnStarter1 = false;
        let classifyCalls1 = 0;

        const h1 = yield* makeStartupHarness({
          config: {
            get startupInspectors() {
              if (!getterFired1) {
                getterFired1 = true;
                const runningId = cut1.lastRunningFiberId();
                getterOnStarter1 = starterId1 !== undefined && runningId === starterId1;
                cut1.armNextYield(runningId);
              }
              return {};
            },
          },
          wrapJournal: (real) => ({
            ...real,
            classifyOnStart: (obs) => {
              classifyCalls1 += 1;
              return real.classifyOnStart(obs);
            },
          }),
        });

        const f1 = yield* Effect.forkScoped(
          Effect.withFiber((fiber) => {
            starterId1 = fiber.id;
            return h1.startup.classifyOnStart();
          }).pipe(Effect.provideService(Scheduler.Scheduler, cut1.scheduler)),
        );
        yield* Effect.addFinalizer(() => cut1.release);
        yield* Deferred.await(cut1.paused);
        const fInt1 = yield* Effect.forkScoped(Fiber.interrupt(f1), { startImmediately: true });
        yield* cut1.release;
        yield* Fiber.join(fInt1);

        assert.isTrue(getterOnStarter1);
        yield* h1.startup.stop();
        const ready = yield* h1.startup.awaitReady;

        // After `stop()`, a second classification call must resolve immediately with
        // `unavailable` and never hang (R-53), while `awaitReady` stays settled.
        const f2 = yield* Effect.forkScoped(h1.startup.classifyOnStart(), {
          startImmediately: true,
        });
        assert.isDefined(f2.pollUnsafe());
        const second = yield* Fiber.join(f2);
        assert.isTrue(ready === "ready" || ready === "unavailable");
        assert.strictEqual(second.readiness, "unavailable");

        // Without `stop()`, interrupting the starter at the same handoff still lets the
        // server-scoped classification finish once and settle readiness to `ready`.
        const cut2 = makeProbeScheduler();
        let starterId2: number | undefined;
        let getterFired2 = false;
        let getterOnStarter2 = false;
        let classifyCalls2 = 0;

        const h2 = yield* makeStartupHarness({
          config: {
            get startupInspectors() {
              if (!getterFired2) {
                getterFired2 = true;
                const runningId = cut2.lastRunningFiberId();
                getterOnStarter2 = starterId2 !== undefined && runningId === starterId2;
                cut2.armNextYield(runningId);
              }
              return {};
            },
          },
          wrapJournal: (real) => ({
            ...real,
            classifyOnStart: (obs) => {
              classifyCalls2 += 1;
              return real.classifyOnStart(obs);
            },
          }),
        });
        const f3 = yield* Effect.forkScoped(
          Effect.withFiber((fiber) => {
            starterId2 = fiber.id;
            return h2.startup.classifyOnStart();
          }).pipe(Effect.provideService(Scheduler.Scheduler, cut2.scheduler)),
        );
        yield* Effect.addFinalizer(() => cut2.release);
        yield* Deferred.await(cut2.paused);
        const fInt2 = yield* Effect.forkScoped(Fiber.interrupt(f3), { startImmediately: true });
        yield* cut2.release;
        yield* Fiber.join(fInt2);

        assert.isTrue(getterOnStarter2);
        assert.strictEqual(yield* h2.startup.awaitReady, "ready");
        const rep2 = yield* h2.startup.classifyOnStart();
        assert.deepStrictEqual(rep2, { readiness: "ready", outcomes: [] });
        assert.strictEqual(classifyCalls2, 1);
        assert.isAtMost(classifyCalls1, 1);
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect("publishes the startup slot before another caller can fork classification", () =>
    Effect.gen(function* () {
      const cut = makeProbeScheduler();
      const firstEntered = Deferred.makeUnsafe<void>();
      const releaseFirst = yield* makeGate();
      let classifications = 0;

      const h = yield* makeStartupHarness({
        wrapJournal: (journal) => ({
          ...journal,
          classifyOnStart: (observe) =>
            Effect.suspend(() => {
              classifications += 1;
              const classify = journal.classifyOnStart(observe);
              return classifications === 1
                ? Deferred.succeed(firstEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseFirst)),
                    Effect.andThen(classify),
                  )
                : classify;
            }),
        }),
      });

      const first = yield* Effect.forkScoped(
        cut.pauseParentAfterFork.pipe(
          Effect.andThen(h.startup.classifyOnStart()),
          Effect.provideService(Scheduler.Scheduler, cut.scheduler),
        ),
        { startImmediately: true },
      );
      yield* Effect.addFinalizer(() => cut.release);
      yield* Deferred.await(cut.paused);
      yield* Deferred.await(firstEntered);
      const second = yield* Effect.forkScoped(h.startup.classifyOnStart(), {
        startImmediately: true,
      });
      yield* Deferred.succeed(releaseFirst, undefined);
      yield* cut.release;

      assert.deepStrictEqual(yield* Fiber.join(first), { readiness: "ready", outcomes: [] });
      assert.deepStrictEqual(yield* Fiber.join(second), { readiness: "ready", outcomes: [] });
      assert.strictEqual(classifications, 1);
    }).pipe(Effect.provide(runLayer)),
  );

  it.effect("stop sees the startup task at the fork handoff", () =>
    Effect.gen(function* () {
      const cut = makeProbeScheduler();
      const entered = Deferred.makeUnsafe<void>();
      const release = yield* makeGate();
      let exited = false;

      const h = yield* makeStartupHarness({
        wrapJournal: (journal) => ({
          ...journal,
          classifyOnStart: (observe) =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(journal.classifyOnStart(observe)),
              Effect.ensuring(
                Effect.sync(() => {
                  exited = true;
                }),
              ),
            ),
        }),
      });

      const starter = yield* Effect.forkScoped(
        cut.pauseParentAfterFork.pipe(
          Effect.andThen(h.startup.classifyOnStart()),
          Effect.provideService(Scheduler.Scheduler, cut.scheduler),
        ),
        { startImmediately: true },
      );
      yield* Effect.addFinalizer(() => cut.release);
      yield* Deferred.await(cut.paused);
      yield* Deferred.await(entered);
      yield* h.startup.stop();
      const exitedByStop = exited;
      const readyAfterStop = yield* h.startup.awaitReady;
      yield* Deferred.succeed(release, undefined);
      yield* cut.release;

      const first = yield* Fiber.join(starter);
      const second = yield* h.startup.classifyOnStart();
      assert.deepStrictEqual(
        { exitedByStop, readyAfterStop, first: first.readiness, second: second.readiness },
        {
          exitedByStop: true,
          readyAfterStop: "unavailable",
          first: "unavailable",
          second: "unavailable",
        },
      );
    }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "drains or settles a published startup whose starter was preempted before the fork (R-50)",
    () =>
      Effect.gen(function* () {
        const cut = makeProbeScheduler();
        let classifications = 0;
        const harness = yield* makeStartupHarness({
          config: {
            get startupInspectors() {
              cut.armNextYield();
              return {};
            },
          },
          wrapJournal: (journal) => ({
            ...journal,
            classifyOnStart: (observe) => {
              classifications += 1;
              return journal.classifyOnStart(observe);
            },
          }),
        });
        const starter = yield* Effect.forkScoped(
          harness.startup
            .classifyOnStart()
            .pipe(Effect.provideService(Scheduler.Scheduler, cut.scheduler)),
          { startImmediately: true },
        );
        yield* Effect.addFinalizer(() => cut.release);
        yield* Deferred.await(cut.paused);

        const stopFiber = yield* Effect.forkScoped(harness.startup.stop(), {
          startImmediately: true,
        });
        const duplicate = yield* Effect.forkScoped(harness.startup.classifyOnStart(), {
          startImmediately: true,
        });
        const stopReturnedBeforeFork = stopFiber.pollUnsafe() !== undefined;
        const duplicateStillWaiting = duplicate.pollUnsafe() === undefined;
        yield* cut.release;
        yield* Fiber.join(stopFiber);
        const first = yield* Fiber.join(starter);
        const second = yield* Fiber.join(duplicate);

        assert.deepStrictEqual(
          { first: first.readiness, second: second.readiness, classifications },
          { first: "unavailable", second: "unavailable", classifications: 0 },
        );
        assert.isFalse(stopReturnedBeforeFork && duplicateStillWaiting);
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect("emits the preserved SkillOperationExecutor.classifyOnStart span name (R-51)", () =>
    Effect.gen(function* () {
      const spanNames: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          spanNames.push(options.name);
          return Tracer.nativeTracer.span(options);
        },
      });
      const harness = yield* makeStartupHarness();
      const report = yield* harness.startup
        .classifyOnStart()
        .pipe(Effect.provideService(Tracer.Tracer, tracer));

      assert.deepStrictEqual(report, { readiness: "ready", outcomes: [] });
      assert.isTrue(spanNames.includes("SkillOperationExecutor.classifyOnStart"));
      assert.isFalse(spanNames.includes("SkillOperationStartup.classifyOnStart"));
    }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "reports unavailable to a classification caller that arrives after stop while keeping historical awaitReady (R-53)",
    () =>
      Effect.gen(function* () {
        let classifications = 0;
        const harness = yield* makeStartupHarness({
          wrapJournal: (journal) => ({
            ...journal,
            classifyOnStart: (observe) => {
              classifications += 1;
              return journal.classifyOnStart(observe);
            },
          }),
        });
        const before = yield* harness.startup.classifyOnStart();
        yield* harness.startup.stop();
        const after = yield* harness.startup.classifyOnStart();
        const historicalReadiness = yield* harness.startup.awaitReady;
        assert.deepStrictEqual(
          {
            before: before.readiness,
            after: after.readiness,
            historicalReadiness,
            classifications,
          },
          {
            before: "ready",
            after: "unavailable",
            historicalReadiness: "ready",
            classifications: 1,
          },
        );
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "exercises startup classification with real worker listLeftovers on a supported host",
    () =>
      Effect.gen(function* () {
        const [platform, arch] = yield* Effect.all([
          HostProcess.Platform,
          HostProcess.Architecture,
        ]);
        if (!WorkerMain.isSupportedWorkerHost(platform, arch)) return;

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-startup-real-worker-" }),
        );
        const checkout = path.join(root, "checkout");
        const agents = path.join(checkout, ".agents");
        const parent = path.join(agents, "skills");
        NodeFS.mkdirSync(parent, { recursive: true });
        const dir = (p: string) => {
          const st = NodeFS.lstatSync(p, { bigint: true });
          return { path: p, identity: { dev: st.dev, ino: st.ino } };
        };
        const makeRealProof = (leaf: string): ProvedTarget => ({
          rootKind: ".agents/skills",
          boundary: dir(checkout),
          parents: [dir(agents), dir(parent)],
          parent: dir(parent),
          leaf,
          entry: { kind: "absent" },
          sourceDefinition: null,
          projectId: null,
          checkoutKey: null,
          git: { kind: "none", reason: "environment" },
          projectWideLink: "unavailable",
          operationClasses: ["filesystem"],
          targetIdentity: SkillOperationTargetIdentity.make(`environment:.agents/skills:${leaf}`),
          observedAt: "obs-real",
        });

        const baseDir = path.join(root, "t3");
        const dbPath = path.join(root, "statev2.sqlite");
        const sqlLayer = Layer.effectDiscard(runMigrations()).pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath })),
        );
        const realBaseDeps = Layer.mergeAll(
          sqlLayer,
          ServerConfig.layerTest(root, baseDir),
          PlatformNodeCrypto.layer,
        ).pipe(Layer.provideMerge(NodeServices.layer));
        const realLayer = Startup.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Journal.layer,
              Worker.layer,
              Layer.succeed(HostProcess.Platform, platform),
              Layer.succeed(HostProcess.Architecture, arch),
              Layer.succeed(HostProcess.ExecutablePath, process.execPath),
              Layer.succeed(HostProcess.IsExecutable, false),
              Layer.succeed(Startup.SkillOperationExecutorConfig, {
                startupInspectors: {
                  setup: {
                    proveTargets: () => Effect.succeed([makeRealProof("leftover-skill")]),
                    observeSteps: () => Effect.succeed(["pre-0"]),
                  },
                },
              }),
            ),
          ),
          Layer.provideMerge(realBaseDeps),
        );

        // Seed a pending op AND create a real attributed stage leftover directory on disk.
        const seeded = yield* Effect.gen(function* () {
          const journal = yield* Journal.SkillOperationJournal;
          return yield* journal.reserve(
            {
              issuerSessionId: SESSION_1,
              requestId: SkillOperationRequestId.make("req-real-leftover"),
              targetIdentity: TARGET_1,
              kind: "setup",
              preconditionDigest: DIGEST_1,
              plan: {
                executorVersion: 1,
                reviewIdDigest: `sha256:${"b".repeat(64)}`,
                direction: "forward",
                operationClass: "filesystem",
                action: "setup",
                plan: { real: true },
              },
              steps: [{ preimage: "pre-0", postimage: "post-0", undo: null }],
            },
            {
              projectId: null,
              claims: [defaultClaim("leftover-skill")],
              checkLive: Effect.succeed(true),
            },
          );
        }).pipe(Effect.provide(Journal.layer.pipe(Layer.provide(realBaseDeps))));
        NodeFS.mkdirSync(path.join(checkout, `.t3-skill-stage-${seeded.operation.opId}`), {
          mode: 0o700,
        });

        yield* Effect.gen(function* () {
          const startup = yield* Startup.SkillOperationStartup;

          // Real worker listLeftovers detects the real .t3-skill-stage-<opId> directory -> repair-required!
          const startReport = yield* startup.classifyOnStart();
          assert.strictEqual(startReport.readiness, "ready");
          assert.deepStrictEqual(startReport.outcomes, [
            { opId: seeded.operation.opId, status: "repair-required" },
          ]);
        }).pipe(Effect.provide(realLayer));
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "classifies observer/worker defects and interrupts and isSafePartialPrefix throws as inconclusive repair-required and omits throwing finish details at startup (R-79 / P3-1)",
    () =>
      Effect.gen(function* () {
        for (const cut of [
          "prove-defect",
          "prove-interrupt",
          "leftovers-defect",
          "leftovers-interrupt",
          "observe-defect",
          "observe-interrupt",
          "safe-partial-throw",
          "build-details-throw",
        ] as const) {
          const h = yield* makeStartupHarness({
            worker: {
              dispatch: (job) => {
                if (job.op === "listLeftovers") {
                  if (cut === "leftovers-defect") {
                    return Effect.die(new Error("startup leftovers defect"));
                  }
                  if (cut === "leftovers-interrupt") return Effect.interrupt;
                  return Effect.succeed([]);
                }
                return Effect.succeed({ kind: "absent" });
              },
            },
            startupInspectors: {
              setup: {
                proveTargets: () => {
                  if (cut === "prove-defect") return Effect.die(new Error("startup prove defect"));
                  if (cut === "prove-interrupt") return Effect.interrupt;
                  return Effect.succeed([fakeProof()]);
                },
                observeSteps: () => {
                  if (cut === "observe-defect") {
                    return Effect.die(new Error("startup observe defect"));
                  }
                  if (cut === "observe-interrupt") return Effect.interrupt;
                  return Effect.succeed(["post-0", "pre-1"]);
                },
                isSafePartialPrefix: () => {
                  if (cut === "safe-partial-throw") {
                    throw new Error("startup isSafePartialPrefix throw");
                  }
                  return true;
                },
                buildFinishDetails: () => {
                  if (cut === "build-details-throw") {
                    throw new Error("startup buildFinishDetails throw");
                  }
                  return { version: 1, targets: [{ ordinal: 0, status: "partial" }] };
                },
              },
            },
          });

          const seeded = yield* h.journal.reserve(
            {
              issuerSessionId: SESSION_1,
              requestId: SkillOperationRequestId.make(`req-startup-r79-${cut}`),
              targetIdentity: TARGET_1,
              kind: "setup",
              preconditionDigest: DIGEST_1,
              plan: {
                executorVersion: 1,
                reviewIdDigest: `sha256:${"c".repeat(64)}`,
                direction: "forward",
                operationClass: "filesystem",
                action: "setup",
                plan: { cut },
              },
              steps: [
                { preimage: "pre-0", postimage: "post-0", undo: null },
                { preimage: "pre-1", postimage: "post-1", undo: null },
              ],
            },
            {
              projectId: null,
              claims: [defaultClaim(`startup-${cut}`)],
              checkLive: Effect.succeed(true),
            },
          );
          if (cut === "safe-partial-throw" || cut === "build-details-throw") {
            yield* h.journal.markStepDone(seeded.operation.opId, 0, absentReceipt);
          }

          const report = yield* h.startup.classifyOnStart();
          assert.strictEqual(report.readiness, "ready", `readiness for ${cut}`);
          const expectedStatus = cut === "build-details-throw" ? "partial" : "repair-required";
          assert.deepStrictEqual(report.outcomes, [
            { opId: seeded.operation.opId, status: expectedStatus },
          ]);
          const settled = yield* h.journal.findById(seeded.operation.opId, { includePaths: false });
          assert.strictEqual(settled?.status, expectedStatus);
          if (cut === "build-details-throw") {
            assert.isNull(settled?.finishDetails);
          }
        }
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "captures proof result iteration and callback getter throws at startup without marking readiness unavailable (R-79 / P3-2)",
    () =>
      Effect.gen(function* () {
        for (const cut of [
          "targets-iterator",
          "images-getter",
          "safe-partial-getter",
          "build-details-getter",
        ] as const) {
          const setupObserver: SkillOperationObserver = {
            proveTargets: () => {
              const targets = [fakeProof()];
              if (cut === "targets-iterator") {
                Object.defineProperty(targets, Symbol.iterator, {
                  get: () => {
                    throw new Error("startup target iteration defect");
                  },
                });
              }
              return Effect.succeed(targets);
            },
            observeSteps: () => {
              const images: Array<string | null> = ["post-0", "pre-1"];
              if (cut === "images-getter") {
                Object.defineProperty(images, 0, {
                  get: () => {
                    throw new Error("startup image getter defect");
                  },
                });
              }
              return Effect.succeed(images);
            },
            isSafePartialPrefix: () => true,
          };
          if (cut === "safe-partial-getter") {
            Object.defineProperty(setupObserver, "isSafePartialPrefix", {
              enumerable: true,
              get: () => {
                throw new Error("startup safe-partial getter defect");
              },
            });
          }
          if (cut === "build-details-getter") {
            Object.defineProperty(setupObserver, "buildFinishDetails", {
              enumerable: true,
              get: () => {
                throw new Error("startup buildFinishDetails getter defect");
              },
            });
          }
          const h = yield* makeStartupHarness({
            startupInspectors: { setup: setupObserver },
          });

          const seeded = yield* h.journal.reserve(
            {
              issuerSessionId: SESSION_1,
              requestId: SkillOperationRequestId.make(`req-startup-r79-p3-2-${cut}`),
              targetIdentity: TARGET_1,
              kind: "setup",
              preconditionDigest: DIGEST_1,
              plan: {
                executorVersion: 1,
                reviewIdDigest: `sha256:${"d".repeat(64)}`,
                direction: "forward",
                operationClass: "filesystem",
                action: "setup",
                plan: { cut },
              },
              steps: [
                { preimage: "pre-0", postimage: "post-0", undo: null },
                { preimage: "pre-1", postimage: "post-1", undo: null },
              ],
            },
            {
              projectId: null,
              claims: [defaultClaim(`startup-p3-2-${cut}`)],
              checkLive: Effect.succeed(true),
            },
          );
          if (cut === "safe-partial-getter" || cut === "build-details-getter") {
            yield* h.journal.markStepDone(seeded.operation.opId, 0, absentReceipt);
          }

          const report = yield* h.startup.classifyOnStart();
          assert.strictEqual(report.readiness, "ready", `readiness for ${cut}`);
          const expectedStatus = cut === "build-details-getter" ? "partial" : "repair-required";
          assert.deepStrictEqual(
            report.outcomes,
            [{ opId: seeded.operation.opId, status: expectedStatus }],
            cut,
          );
          const settled = yield* h.journal.findById(seeded.operation.opId, { includePaths: false });
          assert.strictEqual(settled?.status, expectedStatus, cut);
          if (cut === "build-details-getter") {
            assert.isNull(settled?.finishDetails);
          }
        }
      }).pipe(Effect.provide(runLayer)),
  );

  it.live(
    "verifies adopted tree archives off-loop via worker.verifyArchive at startup without reading archive bytes on the server loop",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const architecture = yield* HostProcess.Architecture;
        if (!WorkerMain.isSupportedWorkerHost(platform, architecture)) {
          return;
        }
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const encoded = encodeSkillTreeArchive([
          { kind: "directory", path: "", mode: 0o755 },
          {
            kind: "file",
            path: "SKILL.md",
            mode: 0o644,
            bytes: new TextEncoder().encode("---\nname: startup-tree\n---\nhello\n"),
          },
        ]);
        assert.isTrue(encoded.ok);
        if (!encoded.ok) return;

        for (const variant of ["intact", "truncated", "foreign", "wrong-digest"] as const) {
          const root = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: `t3-startup-tree-${variant}-` }),
          );
          const baseDir = path.join(root, "t3");
          const dbPath = path.join(root, "statev2.sqlite");
          const undoRoot = path.join(baseDir, "userdata", "library", "undo", "v1");
          const archiveReads: Array<string> = [];
          const verifyCalls: Array<WorkerMain.ArchiveFileSource> = [];

          const trackingFsLayer = Layer.succeed(
            FileSystem.FileSystem,
            FileSystem.make({
              ...fs,
              readFile: (filePath) => {
                if (filePath.startsWith(undoRoot)) {
                  archiveReads.push(filePath);
                }
                return fs.readFile(filePath);
              },
            }),
          );
          const realWorkerWrapped = Layer.effect(
            Worker.SkillMutationWorker,
            Effect.map(Worker.SkillMutationWorker, (realWorker) =>
              Worker.SkillMutationWorker.of({
                ...realWorker,
                verifyArchive: (archive) => {
                  verifyCalls.push(archive);
                  return realWorker.verifyArchive(archive);
                },
                dispatch: (job) =>
                  job.op === "listLeftovers" ? Effect.succeed([]) : realWorker.dispatch(job),
              }),
            ),
          ).pipe(Layer.provide(Layer.fresh(Worker.layer)));

          const observer: SkillOperationObserver = {
            proveTargets: () => Effect.succeed([fakeProof()]),
            observeSteps: () => Effect.succeed(["post-0", "pre-1"]),
            isSafePartialPrefix: () => true,
          };

          const sqlLayer = Layer.effectDiscard(runMigrations()).pipe(
            Layer.provideMerge(NodeSqliteClient.layer({ filename: dbPath })),
          );
          const baseDeps = Layer.mergeAll(
            sqlLayer,
            ServerConfig.layerTest(root, baseDir),
            PlatformNodeCrypto.layer,
          ).pipe(Layer.provideMerge(trackingFsLayer), Layer.provideMerge(NodeServices.layer));
          const fullLayer = Startup.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Journal.layer,
                realWorkerWrapped,
                Layer.succeed(Startup.SkillOperationExecutorConfig, {
                  startupInspectors: { update: observer },
                }),
              ),
            ),
            Layer.provideMerge(baseDeps),
          );

          const scope = yield* Scope.make();
          const ctx = yield* Layer.buildWithScope(fullLayer, scope);
          const journal = ctx.mapUnsafe.get(
            Journal.SkillOperationJournal.key,
          ) as Journal.SkillOperationJournal["Service"];
          const startup = ctx.mapUnsafe.get(
            Startup.SkillOperationStartup.key,
          ) as Startup.SkillOperationStartup["Service"];

          yield* Effect.gen(function* () {
            const seeded = yield* Effect.scoped(
              Effect.gen(function* () {
                const slot = yield* journal.allocateCaptureSlot();
                const stagedPath = path.join(slot.locator.directory.path, slot.locator.fileName);
                const stageBytes =
                  variant === "foreign"
                    ? new TextEncoder().encode("NOT-A-T3SKARC-ARCHIVE")
                    : encoded.archive.bytes;
                const stageDigest =
                  variant === "foreign" ? sha256Digest(stageBytes) : encoded.archive.sha256;
                NodeFS.writeFileSync(stagedPath, stageBytes, { mode: 0o600 });
                const st = NodeFS.lstatSync(stagedPath, { bigint: true });
                const fileIdentity = { dev: st.dev, ino: st.ino };
                yield* slot.recordCaptured(fileIdentity);
                return yield* journal.reserve(
                  {
                    issuerSessionId: SESSION_1,
                    requestId: SkillOperationRequestId.make(`req-startup-tree-${variant}`),
                    targetIdentity: TARGET_1,
                    kind: "update",
                    preconditionDigest: DIGEST_1,
                    plan: {
                      executorVersion: 1,
                      reviewIdDigest: `sha256:${"a".repeat(64)}`,
                      direction: "forward",
                      operationClass: "filesystem",
                      action: "update",
                      plan: { variant },
                    },
                    steps: [
                      {
                        preimage: "pre-0",
                        postimage: "post-0",
                        undo: {
                          kind: "staged-archive",
                          slot,
                          sha256: stageDigest,
                          byteLength: stageBytes.byteLength,
                          fileIdentity,
                        },
                      },
                      { preimage: "pre-1", postimage: "post-1", undo: null },
                    ],
                  },
                  {
                    projectId: null,
                    claims: [defaultClaim(`startup-tree-${variant}`)],
                    checkLive: Effect.succeed(true),
                  },
                );
              }),
            );
            yield* journal.markStepDone(seeded.operation.opId, 0, absentReceipt);

            const adoptedPath = path.join(undoRoot, seeded.operation.opId, "0.bin");
            if (variant === "truncated") {
              NodeFS.truncateSync(adoptedPath, Math.max(1, encoded.archive.byteLength - 4));
            } else if (variant === "wrong-digest") {
              const tampered = Buffer.from(encoded.archive.bytes);
              tampered[tampered.byteLength - 1] = tampered[tampered.byteLength - 1]! ^ 0xff;
              NodeFS.writeFileSync(adoptedPath, tampered, { mode: 0o600 });
            }

            const report = yield* startup.classifyOnStart();
            assert.strictEqual(report.readiness, "ready", variant);
            const expectedStatus = variant === "intact" ? "partial" : "repair-required";
            assert.deepStrictEqual(
              report.outcomes,
              [{ opId: seeded.operation.opId, status: expectedStatus }],
              variant,
            );
            assert.lengthOf(verifyCalls, 1, `verifyArchive called once for ${variant}`);
            assert.deepStrictEqual(
              archiveReads,
              [],
              `zero server-loop archive reads for ${variant}`,
            );
          }).pipe(Effect.ensuring(Scope.close(scope, Exit.void)));
        }
      }).pipe(Effect.provide(runLayer)),
  );

  it.effect(
    "never auto-applies pending repair operations on startup and supports allowZeroTargets for pending gone-checkout acknowledgements (C4 part 3)",
    () =>
      Effect.gen(function* () {
        const observedByOp = new Map<string, ReadonlyArray<string | null>>();
        let leftoverCalls = 0;

        const h = yield* makeStartupHarness({
          worker: {
            dispatch: (job) => {
              if (job.op === "listLeftovers") {
                leftoverCalls += 1;
                return Effect.succeed([]);
              }
              return Effect.fail(new Worker.SkillMutationWorkerError({ reason: "unsupported" }));
            },
          },
          startupInspectors: {
            update: {
              allowZeroTargets: (_op, plan) =>
                typeof plan === "object" && plan !== null && "gone" in plan && plan.gone === true,
              proveTargets: (op, plan) =>
                typeof plan === "object" && plan !== null && "gone" in plan && plan.gone === true
                  ? Effect.succeed([])
                  : Effect.succeed([fakeProof(op.opId)]),
              observeSteps: (op) => Effect.succeed(observedByOp.get(op.opId) ?? null),
            },
          },
        });

        const seedParent = (suffix: string) =>
          Effect.gen(function* () {
            const c = defaultClaim(`startup-rep-${suffix}`);
            const parent = yield* h.journal.reserve(
              {
                issuerSessionId: SESSION_1,
                requestId: SkillOperationRequestId.make(`req-startup-parent-${suffix}`),
                targetIdentity: SkillOperationTargetIdentity.make(
                  `environment:.agents/skills:startup-parent-${suffix}`,
                ),
                kind: "update",
                preconditionDigest: DIGEST_1,
                plan: {
                  executorVersion: 1,
                  reviewIdDigest: `sha256:${"a".repeat(64)}`,
                  direction: "forward",
                  operationClass: "filesystem",
                  action: "update",
                  plan: { suffix },
                },
                steps: [{ preimage: "p-pre", postimage: "p-post", undo: null }],
              },
              { projectId: null, claims: [c], checkLive: Effect.succeed(true) },
            );
            yield* h.journal.finish(parent.operation.opId, "repair-required");
            return { parent: parent.operation, claim: c };
          });

        // 1. Pending repair with all steps already marked done and matching postimages:
        // startup MUST fail closed to repair-required (cannot run finishRepair / CAS here).
        const s1 = yield* seedParent("all-done");
        const repAllDone = (yield* h.journal.reserve(
          {
            issuerSessionId: SESSION_1,
            requestId: SkillOperationRequestId.make("req-startup-rep-all-done"),
            targetIdentity: SkillOperationTargetIdentity.make(
              `skill:repair:v1:fs:${s1.parent.opId}`,
            ),
            kind: "update",
            preconditionDigest: DIGEST_1,
            plan: {
              executorVersion: 1,
              reviewIdDigest: `sha256:${"b".repeat(64)}`,
              direction: "repair",
              operationClass: "filesystem",
              action: "repair-copy",
              plan: { gone: false },
            },
            steps: [{ preimage: "r-pre", postimage: "r-post", undo: null }],
          },
          {
            projectId: null,
            claims: [s1.claim],
            related: { opId: s1.parent.opId, purpose: "repair" },
            checkLive: Effect.succeed(true),
          },
        )).operation;
        yield* h.journal.markStepDone(repAllDone.opId, 0, absentReceipt);
        observedByOp.set(repAllDone.opId, ["r-post"]);

        // 2. Pending zero-target gone-checkout acknowledge with 0 visible steps -> conflict without listLeftovers.
        const s2 = yield* seedParent("gone-unchanged");
        const repGone = (yield* h.journal.reserve(
          {
            issuerSessionId: SESSION_1,
            requestId: SkillOperationRequestId.make("req-startup-rep-gone"),
            targetIdentity: SkillOperationTargetIdentity.make(
              `skill:repair:v1:ack:${s2.parent.opId}:none`,
            ),
            kind: "update",
            preconditionDigest: DIGEST_1,
            plan: {
              executorVersion: 1,
              reviewIdDigest: `sha256:${"c".repeat(64)}`,
              direction: "repair",
              operationClass: "filesystem",
              action: "repair-copy",
              plan: { gone: true },
            },
            steps: [{ preimage: "ack-pre", postimage: "ack-post", undo: null }],
          },
          {
            projectId: null,
            claims: [s2.claim],
            related: { opId: s2.parent.opId, purpose: "repair", mode: "acknowledge" },
            checkLive: Effect.succeed(true),
          },
        )).operation;
        observedByOp.set(repGone.opId, ["ack-pre"]);

        const report = yield* h.startup.classifyOnStart();
        assert.strictEqual(report.readiness, "ready");
        assert.deepStrictEqual(
          Object.fromEntries(report.outcomes.map((entry) => [entry.opId, entry.status])),
          {
            [repAllDone.opId]: "repair-required",
            [repGone.opId]: "conflict",
          },
        );
        // Only repAllDone had targets and called listLeftovers; repGone skipped listLeftovers.
        assert.strictEqual(leftoverCalls, 1);
        assert.strictEqual(
          (yield* h.journal.findById(s1.parent.opId, { includePaths: false }))?.status,
          "repair-required",
        );
        assert.strictEqual(
          (yield* h.journal.findById(s2.parent.opId, { includePaths: false }))?.status,
          "repair-required",
        );
      }).pipe(Effect.provide(runLayer)),
  );
});
