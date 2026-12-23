// @effect-diagnostics-next-line nodeBuiltinImport:off -- Local Git fixture setup and umask probe.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- File digest assertions in disposable repos.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous filesystem mutations for race and adversarial tests.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, VcsProcessOutputLimitError } from "@t3tools/contracts";
import { SkillOperationTargetIdentity } from "@t3tools/contracts/skillOperations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as SqlClient from "effect/sql/SqlClient";

import journalMigration from "../persistence/Migrations/129_SkillOperationJournal.ts";
import claimsMigration from "../persistence/Migrations/130_SkillOperationClaims.ts";
import placementsMigration from "../persistence/Migrations/131_SkillPlacements.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as Excludes from "./GitSkillExcludes.ts";
import type { ProvedTarget } from "./SkillMutationTarget.ts";
import * as Worker from "./SkillMutationWorker.ts";
import { makeIsTrackedSkillName } from "./skillGitIndex.ts";
import { planLinkRules, syncLinkRules } from "./skillLinkRules.ts";
import {
  SKILL_EXCLUDE_MAX_BYTES,
  SKILL_EXCLUDE_TEMP_PREFIX,
  SKILL_RESERVED_EXCLUDE_LINES,
} from "./skillGitPaths.ts";
import { openSkillTreeNative, type SkillTreeNative } from "./skillTreeNative.ts";

const ENV_A = EnvironmentId.make("env-alpha");
const ENV_B = EnvironmentId.make("env-beta");
const STAGE_SLOT = ".t3-skill-stage-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const QUARANTINE_SLOT = ".t3-skill-quarantine-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SWAP_SLOT = ".agents/skills/.t3-skill-swap-cccccccccccccccccccccccccccccccc";

const requireFfi = NodeModule.createRequire(import.meta.url);
type Addon = typeof import("ffi-rs");
type Call = Parameters<Addon["load"]>[0];
type CallResult = { value: number; errnoCode: number; errnoMessage: string };

const nativeProbe =
  (intercept: (call: Call, run: () => CallResult) => CallResult): typeof openSkillTreeNative =>
  (platform, architecture) =>
    openSkillTreeNative(platform, architecture, () => {
      const addon = requireFfi("ffi-rs") as Addon;
      return {
        ...addon,
        load: new Proxy(addon.load, {
          apply: (target, receiver, args: [Call]) =>
            intercept(args[0], () => Reflect.apply(target, receiver, args) as CallResult),
        }),
      };
    });

const wrapNative =
  (wrap: (native: SkillTreeNative) => SkillTreeNative): typeof openSkillTreeNative =>
  (platform, architecture) => {
    const opened = openSkillTreeNative(platform, architecture);
    return {
      [Symbol.dispose]: () => opened[Symbol.dispose](),
      native: wrap(opened.native),
    };
  };

const isPosix = Effect.map(
  HostProcess.Platform,
  (platform) => platform === "darwin" || platform === "linux",
);

const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.test",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.test",
    },
  });

const sha256File = (filePath: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(filePath)).digest("hex");

const dirRecord = (pathname: string) => {
  const stat = NodeFS.lstatSync(pathname, { bigint: true });
  return { path: pathname, identity: { dev: stat.dev, ino: stat.ino } };
};

const readProcessUmask = () =>
  Number.parseInt(
    NodeChildProcess.execFileSync("/bin/sh", ["-c", "umask"], {
      encoding: "utf8",
      env: {},
      stdio: ["ignore", "pipe", "pipe"],
    }).trim(),
    8,
  );

const repoFixture = Effect.fn("GitSkillExcludes.testFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-c1-" }));
  const repo = path.join(temp, "repo");
  const worktree = path.join(temp, "worktree");
  const materialized = path.join(temp, "materialized");
  NodeFS.mkdirSync(repo, { recursive: true });
  NodeFS.mkdirSync(materialized, { recursive: true });
  NodeFS.writeFileSync(path.join(materialized, "SKILL.md"), "# materialized\n");

  git(repo, "init", "-q");
  NodeFS.writeFileSync(path.join(repo, "README.md"), "hello\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-q", "-m", "initial");
  git(repo, "worktree", "add", "-q", worktree, "-b", "wt-branch");

  const commonDir = yield* fs.realPath(path.join(repo, ".git"));
  const worktreeGitDir = yield* fs.realPath(
    git(worktree, "rev-parse", "--path-format=absolute", "--absolute-git-dir").trim(),
  );
  const infoDir = path.join(commonDir, "info");
  const excludeFile = path.join(infoDir, "exclude");

  const registeredTarget = (): Excludes.GitSkillExcludeTarget => ({
    boundary: dirRecord(repo),
    git: {
      kind: "owned",
      commonDir: dirRecord(commonDir),
      gitDir: dirRecord(commonDir),
    },
  });

  const worktreeTarget = (): Excludes.GitSkillExcludeTarget => ({
    boundary: dirRecord(worktree),
    git: {
      kind: "owned",
      commonDir: dirRecord(commonDir),
      gitDir: dirRecord(worktreeGitDir),
    },
  });

  return {
    fs,
    path,
    temp,
    repo,
    worktree,
    materialized,
    commonDir,
    worktreeGitDir,
    infoDir,
    excludeFile,
    registeredTarget,
    worktreeTarget,
  };
});

const baseLayer = Layer.mergeAll(
  NodeServices.layer,
  VcsProcess.layer.pipe(Layer.provide(NodeServices.layer)),
);

const serviceLayer = Excludes.layer.pipe(Layer.provideMerge(baseLayer));

const rulesLayer = Layer.mergeAll(
  serviceLayer,
  Worker.layer.pipe(Layer.provide(baseLayer)),
  NodeSqliteClient.layer({ filename: ":memory:" }),
);

const linkRuleFixture = Effect.fn("GitSkillExcludes.testLinkRuleFixture")(function* () {
  const fx = yield* repoFixture();
  const sql = yield* SqlClient.SqlClient;
  yield* journalMigration;
  yield* claimsMigration;
  yield* placementsMigration;
  const excludes = yield* Excludes.GitSkillExcludes;
  const worker = yield* Worker.SkillMutationWorker;
  const agents = fx.path.join(fx.repo, ".agents");
  const skills = fx.path.join(agents, "skills");
  yield* fx.fs.makeDirectory(skills, { recursive: true });
  const proof: ProvedTarget = {
    ...fx.registeredTarget(),
    rootKind: ".agents/skills",
    parents: [dirRecord(agents), dirRecord(skills)],
    parent: dirRecord(skills),
    leaf: "Review",
    entry: { kind: "absent" },
    sourceDefinition: null,
    projectId: null,
    checkoutKey: null,
    operationClasses: ["filesystem"],
    projectWideLink: "registered",
    targetIdentity: SkillOperationTargetIdentity.make("rule-test"),
    observedAt: "2026-12-01T12:00:00Z",
  };
  return { ...fx, sql, proof, deps: { sql, excludes, worker } };
});

it.live("keeps a pending Link claim without freezing other repo rules", () =>
  Effect.gen(function* () {
    if (!(yield* isPosix)) return;
    const fx = yield* linkRuleFixture();
    const id = "a".repeat(32);
    const plan = JSON.stringify({
      plan: { mode: "link", witness: { git: { commonDirPath: fx.commonDir } } },
    });
    yield* fx.sql`
      INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
        operation_kind, schema_version, status, precondition_digest, plan_json, reserved_bytes, created_at)
      VALUES (${id}, 'session', 'link', 'target', 'update', 1, 'pending', 'digest', ${plan}, 0, 0)
    `;
    yield* fx.sql`
      INSERT INTO skill_operation_claims (op_id, ordinal, logical_root_key, physical_root_key, leaf_key)
      VALUES (${id}, 0, 'another-logical-root', 'another-physical-root', 'review')
    `;
    const planned = yield* planLinkRules(fx.deps, fx.proof, {
      inspectedLeaves: ["Review", "unused"],
    });
    expect(planned.hasActiveRepoCopyOp).toBe(false);
    expect([...planned.leaves]).toEqual(["Review"]);
    expect(yield* syncLinkRules(fx.deps, fx.proof, ENV_A, { add: "another" })).toEqual({
      kept: false,
    });
  }).pipe(Effect.scoped, Effect.provide(rulesLayer)),
);

it.live(
  "holds exclude writes for pending and repair-required Copy plans in the same common dir",
  () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* linkRuleFixture();
      expect(
        (yield* syncLinkRules(fx.deps, fx.proof, ENV_A, { add: "Review" })).reason,
      ).toBeUndefined();
      const before = sha256File(fx.excludeFile);
      const id = "b".repeat(32);
      const plan = JSON.stringify({ plan: { witness: { git: { commonDirPath: fx.commonDir } } } });
      yield* fx.sql`
      INSERT INTO skill_operations (op_id, issuer_session_id, request_id, target_identity,
        operation_kind, schema_version, status, precondition_digest, plan_json, reserved_bytes, created_at)
      VALUES (${id}, 'session', 'copy', 'target', 'update', 1, 'pending', 'digest', ${plan}, 0, 0)
    `;
      for (const status of ["pending", "repair-required"]) {
        if (status === "repair-required") {
          yield* fx.sql`UPDATE skill_operations SET status = ${status}, finished_at = 1 WHERE op_id = ${id}`;
        }
        expect(yield* syncLinkRules(fx.deps, fx.proof, ENV_A, { add: "new" })).toEqual({
          kept: false,
          reason: "git-exclude-busy",
        });
        expect(yield* syncLinkRules(fx.deps, fx.proof, ENV_A, { drop: "Review" })).toEqual({
          kept: true,
        });
        expect(sha256File(fx.excludeFile)).toBe(before);
      }
    }).pipe(Effect.scoped, Effect.provide(rulesLayer)),
);

it.live(
  "keeps shallow symlink observations and unreadable rule state, excluding only the previewed leaf",
  () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* linkRuleFixture();
      const inspectedLeaves = ["Review", "other"];
      for (const leaf of inspectedLeaves) {
        yield* syncLinkRules(fx.deps, fx.proof, ENV_A, { add: leaf });
        yield* fx.fs.symlink(fx.materialized, fx.path.join(fx.proof.parent.path, leaf));
      }
      const input = {
        inspectedLeaves,
        drop: "review",
        exclude: { operationId: "a".repeat(32) },
      };
      const plan = yield* planLinkRules(fx.deps, fx.proof, input);
      expect([...plan.leaves]).toEqual(["other"]);
      expect(plan.kept).toBe(false);
      const { inspectedLeaves: _inspected, ...drop } = input;
      expect((yield* syncLinkRules(fx.deps, fx.proof, ENV_A, drop)).kept).toBe(true);
      yield* fx.sql`DROP TABLE skill_placements`;
      const unreadable = yield* planLinkRules(fx.deps, fx.proof, input);
      expect([...unreadable.leaves]).toEqual(inspectedLeaves);
      expect(unreadable.kept).toBe(true);
      expect(yield* syncLinkRules(fx.deps, fx.proof, ENV_A, drop)).toEqual({
        kept: true,
        reason: "git-exclude-unavailable",
      });
    }).pipe(Effect.scoped, Effect.provide(rulesLayer)),
);

it.live("keeps an Unlink rule until all worktree realizations are missing", () =>
  Effect.gen(function* () {
    if (!(yield* isPosix)) return;
    const fx = yield* linkRuleFixture();
    const placementId = "c".repeat(32);
    const digest = `sha256:${"a".repeat(64)}`;
    const drop = { drop: "Review", exclude: { placementId } };
    yield* fx.sql`
      INSERT INTO skill_placements (placement_id, scope_kind, project_id, root_kind, leaf,
        leaf_key, mode, package_id, revision_id, component_id, intent, materialized_tree_digest,
        row_version, created_at, updated_at)
      VALUES (${placementId}, 'project', 'project', '.agents/skills', 'Review', 'review',
        'link', 'package', ${digest}, 'skill', 'active', ${digest}, 1, 0, 0)
    `;
    for (const [key, pathname, scope] of [
      ["registered", fx.repo, "registered"],
      ["first", fx.path.join(fx.temp, "first-worktree"), "worktree"],
      ["second", fx.worktree, "worktree"],
    ] as const) {
      const locator = JSON.stringify({ scope, git: { commonDirPath: fx.commonDir } });
      yield* fx.sql`
        INSERT INTO skill_realizations (placement_id, checkout_key, alias_kind,
          checkout_locator_json, owned_root_id, leaf, leaf_key, entry_identity,
          literal_target, revision_id, observed_state)
        VALUES (${placementId}, ${key}, 'neutral', ${locator}, ${pathname}, 'Review',
          'review', 'dev:1:ino:1', ${fx.materialized}, ${digest}, 'present')
      `;
      if (key === "registered") {
        yield* syncLinkRules(fx.deps, fx.proof, ENV_A, { add: "Review" });
        expect(yield* syncLinkRules(fx.deps, fx.proof, ENV_A, drop)).toEqual({ kept: false });
        yield* syncLinkRules(fx.deps, fx.proof, ENV_A, { add: "Review" });
      }
    }

    yield* fx.fs.makeDirectory(fx.path.join(fx.worktree, ".agents/skills"), { recursive: true });
    yield* fx.fs.symlink(fx.materialized, fx.path.join(fx.worktree, ".agents/skills/Review"));
    yield* fx.sql`UPDATE skill_realizations SET observed_state = 'missing', entry_identity = NULL
      WHERE placement_id = ${placementId} AND checkout_key = 'first'`;
    expect(yield* syncLinkRules(fx.deps, fx.proof, ENV_A, drop)).toEqual({ kept: true });
    expect(
      yield* fx.deps.excludes.sync({
        target: fx.worktreeTarget(),
        environmentId: ENV_A,
        rules: { managedLinkLeaves: ["Review"], slotsInUse: true },
        verifyPaths: [".agents/skills/Review"],
      }),
    ).toMatchObject({ status: "effective", changed: false });

    yield* fx.sql`UPDATE skill_placements SET intent = 'unlinked' WHERE placement_id = ${placementId}`;
    yield* fx.sql`UPDATE skill_realizations SET observed_state = 'missing', entry_identity = NULL
      WHERE placement_id = ${placementId} AND checkout_key = 'registered'`;
    expect(yield* syncLinkRules(fx.deps, fx.proof, ENV_A, { drop: "Review" })).toEqual({
      kept: true,
    });
    yield* fx.fs.remove(fx.path.join(fx.worktree, ".agents/skills/Review"));
    yield* fx.sql`UPDATE skill_realizations SET observed_state = 'missing', entry_identity = NULL
      WHERE placement_id = ${placementId} AND checkout_key = 'second'`;
    expect(yield* syncLinkRules(fx.deps, fx.proof, ENV_A, drop)).toEqual({ kept: false });
  }).pipe(Effect.scoped, Effect.provide(rulesLayer)),
);

it.live(
  "verifies Link excludes and tracked names in a split index without running local hooks",
  () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* linkRuleFixture();
      git(fx.repo, "update-index", "--split-index");
      const shared = git(fx.repo, "rev-parse", "--shared-index-path").trim();
      expect(shared).toContain("sharedindex.");
      const marker = fx.path.join(fx.temp, "hook-ran");
      const hook = fx.path.join(fx.temp, "post-index-change");
      yield* fx.fs.writeFileString(hook, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
      git(fx.repo, "config", "core.hooksPath", fx.temp);
      git(fx.repo, "config", "core.fsmonitor", hook);
      const tracked = yield* makeIsTrackedSkillName;
      const location = { repoRoot: fx.repo, gitDir: fx.commonDir, commonDir: fx.commonDir };
      expect(yield* tracked(location, "README.md")).toBe(true);
      expect(yield* syncLinkRules(fx.deps, fx.proof, ENV_A, { add: "Review" })).toEqual({
        kept: false,
      });
      expect(git(fx.repo, "check-ignore", "--no-index", ".agents/skills/Review").trim()).toBe(
        ".agents/skills/Review",
      );
      expect(yield* fx.fs.exists(marker)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(rulesLayer)),
);

const withVcsSpy = (
  spy: (
    input: VcsProcess.VcsProcessInput,
    run: (input: VcsProcess.VcsProcessInput) => ReturnType<VcsProcess.VcsProcess["Service"]["run"]>,
  ) => ReturnType<VcsProcess.VcsProcess["Service"]["run"]>,
) =>
  Excludes.layer.pipe(
    Layer.provide(
      Layer.effect(
        VcsProcess.VcsProcess,
        Effect.gen(function* () {
          const inner = yield* VcsProcess.VcsProcess;
          return VcsProcess.VcsProcess.of({
            run: (input) => spy(input, inner.run),
            runGit: (input) =>
              spy({ ...input, command: "git" }, (next) =>
                inner.runGit({
                  ...input,
                  ...next,
                }),
              ),
          });
        }),
      ),
    ),
    Layer.provideMerge(baseLayer),
  );

it.layer(baseLayer)("GitSkillExcludes", (it) => {
  it.effect(
    "enforces exclusive non-blocking flock across independent descriptors in one process",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const platform = yield* HostProcess.Platform;
        const architecture = yield* HostProcess.Architecture;
        const fx = yield* repoFixture();

        using lib = openSkillTreeNative(platform, architecture);
        const fd1 = lib.native.openRoot(fx.infoDir);
        const fd2 = lib.native.openRoot(fx.infoDir);
        try {
          lib.native.flock(fd1, "exclusive-nonblocking");
          expect(() => lib.native.flock(fd2, "exclusive-nonblocking")).toThrow(
            expect.objectContaining({ call: "flock", reason: "busy" }),
          );
          lib.native.flock(fd1, "unlock");
          lib.native.flock(fd2, "exclusive-nonblocking");
          lib.native.flock(fd2, "unlock");
        } finally {
          lib.native.close(fd2);
          lib.native.close(fd1);
        }
      }),
  );

  it.effect(
    "writes the block for a registered checkout and linked worktree so Git status and add -A ignore slots and managed Links",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* repoFixture();
        const excludes = yield* Excludes.GitSkillExcludes;
        const specialLeaves = [
          "review",
          "my skill",
          "trailing ",
          "#hash",
          "!bang",
          "a*b",
          "a[0]b",
          "a\\b",
          "café",
        ];

        // A tracked sibling aXb must neither obstruct literal a*b nor be ignored by it.
        const siblingPath = fx.path.join(fx.repo, ".agents/skills/aXb");
        NodeFS.mkdirSync(siblingPath, { recursive: true });
        NodeFS.writeFileSync(fx.path.join(siblingPath, "SKILL.md"), "# sibling\n");
        git(fx.repo, "add", ".agents/skills/aXb/SKILL.md");
        git(fx.repo, "commit", "-q", "-m", "track sibling");

        const indexBefore = sha256File(fx.path.join(fx.commonDir, "index"));
        const verifyPaths = [
          STAGE_SLOT,
          `${STAGE_SLOT}/SKILL.md`,
          QUARANTINE_SLOT,
          `${QUARANTINE_SLOT}/SKILL.md`,
          SWAP_SLOT,
        ];

        const regResult = yield* excludes.sync({
          target: fx.registeredTarget(),
          environmentId: ENV_A,
          rules: { managedLinkLeaves: specialLeaves, slotsInUse: true },
          verifyPaths,
        });
        expect(regResult).toMatchObject({
          status: "effective",
          changed: true,
          blockPresent: true,
        });
        expect(sha256File(fx.path.join(fx.commonDir, "index"))).toBe(indexBefore);

        // Create real slots and managed Link symlinks in the registered checkout.
        NodeFS.mkdirSync(fx.path.join(fx.repo, STAGE_SLOT), { recursive: true });
        NodeFS.writeFileSync(fx.path.join(fx.repo, STAGE_SLOT, "SKILL.md"), "stage\n");
        NodeFS.mkdirSync(fx.path.join(fx.repo, QUARANTINE_SLOT), { recursive: true });
        NodeFS.writeFileSync(fx.path.join(fx.repo, QUARANTINE_SLOT, "SKILL.md"), "quarantine\n");
        NodeFS.mkdirSync(fx.path.join(fx.repo, ".agents/skills"), { recursive: true });
        NodeFS.symlinkSync(fx.materialized, fx.path.join(fx.repo, SWAP_SLOT));
        for (const leaf of specialLeaves) {
          NodeFS.symlinkSync(fx.materialized, fx.path.join(fx.repo, ".agents/skills", leaf));
        }

        expect(git(fx.repo, "status", "--porcelain")).toBe("");
        git(fx.repo, "add", "-A");
        expect(git(fx.repo, "status", "--porcelain")).toBe("");

        // Linked worktree writes to the COMMON Git directory (already identical here) and honors exclusions.
        const wtResult = yield* excludes.sync({
          target: fx.worktreeTarget(),
          environmentId: ENV_A,
          rules: { managedLinkLeaves: specialLeaves, slotsInUse: true },
          verifyPaths,
        });
        expect(wtResult).toMatchObject({
          status: "effective",
          changed: false,
          blockPresent: true,
        });
        expect(NodeFS.existsSync(fx.path.join(fx.worktreeGitDir, "info", "exclude"))).toBe(false);

        NodeFS.mkdirSync(fx.path.join(fx.worktree, STAGE_SLOT), { recursive: true });
        NodeFS.writeFileSync(fx.path.join(fx.worktree, STAGE_SLOT, "SKILL.md"), "stage\n");
        NodeFS.mkdirSync(fx.path.join(fx.worktree, QUARANTINE_SLOT), { recursive: true });
        NodeFS.writeFileSync(fx.path.join(fx.worktree, QUARANTINE_SLOT, "SKILL.md"), "q\n");
        NodeFS.mkdirSync(fx.path.join(fx.worktree, ".agents/skills"), { recursive: true });
        NodeFS.symlinkSync(fx.materialized, fx.path.join(fx.worktree, SWAP_SLOT));
        NodeFS.symlinkSync(fx.materialized, fx.path.join(fx.worktree, ".agents/skills", "review"));

        expect(git(fx.worktree, "status", "--porcelain")).toBe("");
        git(fx.worktree, "add", "-A");
        expect(git(fx.worktree, "status", "--porcelain")).toBe("");

        // A file tracked only in the worktree's index obstructs the worktree without obstructing the main checkout.
        const wtTrackedSlot = fx.path.join(fx.worktree, ".t3-skill-stage-tracked/file.txt");
        NodeFS.mkdirSync(fx.path.dirname(wtTrackedSlot), { recursive: true });
        NodeFS.writeFileSync(wtTrackedSlot, "tracked in wt\n");
        git(fx.worktree, "add", "-f", ".t3-skill-stage-tracked/file.txt");

        expect(
          yield* excludes.sync({
            target: fx.worktreeTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toMatchObject({
          status: "ineffective",
          obstruction: "tracked",
          name: ".t3-skill-stage-tracked/file.txt",
        });
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toMatchObject({ status: "effective" });
      }).pipe(Effect.provide(serviceLayer)),
  );

  it.effect(
    "writes nothing on an unchanged rule set (same inode and mtime) and cleans up removed rules",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* repoFixture();
        const excludes = yield* Excludes.GitSkillExcludes;
        const userPrefix = "# personal exclude\n*.local\n";
        NodeFS.writeFileSync(fx.excludeFile, userPrefix);
        NodeFS.chmodSync(fx.excludeFile, 0o600);

        const first = yield* excludes.sync({
          target: fx.registeredTarget(),
          environmentId: ENV_A,
          rules: { managedLinkLeaves: ["beta", "alpha"], slotsInUse: true },
          verifyPaths: [STAGE_SLOT],
        });
        expect(first).toMatchObject({ status: "effective", changed: true, blockPresent: true });
        const statAfterFirst = NodeFS.lstatSync(fx.excludeFile, { bigint: true });
        expect(Number(statAfterFirst.mode & 0o777n)).toBe(0o600);

        const second = yield* excludes.sync({
          target: fx.registeredTarget(),
          environmentId: ENV_A,
          rules: { managedLinkLeaves: ["alpha", "beta", "alpha"], slotsInUse: false },
          verifyPaths: [STAGE_SLOT],
        });
        expect(second).toMatchObject({ status: "effective", changed: false, blockPresent: true });
        const statAfterSecond = NodeFS.lstatSync(fx.excludeFile, { bigint: true });
        expect(statAfterSecond.ino).toBe(statAfterFirst.ino);
        expect(statAfterSecond.mtimeNs).toBe(statAfterFirst.mtimeNs);

        // Removing one leaf removes only that leaf and keeps mode 0600.
        const dropBeta = yield* excludes.sync({
          target: fx.registeredTarget(),
          environmentId: ENV_A,
          rules: { managedLinkLeaves: ["alpha"], slotsInUse: false },
          verifyPaths: [STAGE_SLOT],
        });
        expect(dropBeta).toMatchObject({ status: "effective", changed: true, blockPresent: true });
        const bodyAfterDrop = NodeFS.readFileSync(fx.excludeFile, "utf8");
        expect(bodyAfterDrop).toContain("/.agents/skills/alpha");
        expect(bodyAfterDrop).not.toContain("/.agents/skills/beta");
        expect(Number(NodeFS.lstatSync(fx.excludeFile).mode & 0o777)).toBe(0o600);

        // Empty leaves with slotsInUse: true keeps the reserved block.
        const keepSlots = yield* excludes.sync({
          target: fx.registeredTarget(),
          environmentId: ENV_A,
          rules: { managedLinkLeaves: [], slotsInUse: true },
          verifyPaths: [STAGE_SLOT],
        });
        expect(keepSlots).toMatchObject({ status: "effective", changed: true, blockPresent: true });
        for (const reserved of SKILL_RESERVED_EXCLUDE_LINES) {
          expect(NodeFS.readFileSync(fx.excludeFile, "utf8")).toContain(reserved);
        }

        // Empty leaves with slotsInUse: false removes the entire block and restores user bytes verbatim.
        const removed = yield* excludes.sync({
          target: fx.registeredTarget(),
          environmentId: ENV_A,
          rules: { managedLinkLeaves: [], slotsInUse: false },
          verifyPaths: [],
        });
        expect(removed).toEqual({
          status: "effective",
          changed: true,
          blockPresent: false,
          blockDigest: null,
        });
        expect(NodeFS.readFileSync(fx.excludeFile, "utf8")).toBe(userPrefix);

        // Repeating removal writes nothing.
        const statBeforeRepeat = NodeFS.lstatSync(fx.excludeFile, { bigint: true });
        const repeatRemoved = yield* excludes.sync({
          target: fx.registeredTarget(),
          environmentId: ENV_A,
          rules: { managedLinkLeaves: [], slotsInUse: false },
          verifyPaths: [],
        });
        expect(repeatRemoved).toEqual({
          status: "effective",
          changed: false,
          blockPresent: false,
          blockDigest: null,
        });
        const statAfterRepeat = NodeFS.lstatSync(fx.excludeFile, { bigint: true });
        expect(statAfterRepeat.ino).toBe(statBeforeRepeat.ino);
        expect(statAfterRepeat.mtimeNs).toBe(statBeforeRepeat.mtimeNs);

        // Install then removal leaves an unterminated user last rule byte-identical (P3-2).
        const unterminated = "*.backup";
        NodeFS.writeFileSync(fx.excludeFile, unterminated);
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toMatchObject({ status: "effective", changed: true, blockPresent: true });
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: [], slotsInUse: false },
            verifyPaths: [],
          }),
        ).toMatchObject({ status: "effective", changed: true, blockPresent: false });
        expect(NodeFS.readFileSync(fx.excludeFile, "utf8")).toBe(unterminated);
      }).pipe(Effect.provide(serviceLayer)),
  );

  it.effect(
    "creates a missing info directory and exclude file with modes from the process umask",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* repoFixture();
        const excludes = yield* Excludes.GitSkillExcludes;
        NodeFS.rmSync(fx.infoDir, { recursive: true, force: true });
        const umask = readProcessUmask();

        const result = yield* excludes.sync({
          target: fx.registeredTarget(),
          environmentId: ENV_A,
          rules: { managedLinkLeaves: ["review"], slotsInUse: true },
          verifyPaths: [STAGE_SLOT],
        });
        expect(result).toMatchObject({ status: "effective", changed: true, blockPresent: true });
        const infoMode = NodeFS.lstatSync(fx.infoDir).mode & 0o777;
        const excludeMode = NodeFS.lstatSync(fx.excludeFile).mode & 0o777;
        expect(infoMode).toBe(0o777 & ~umask);
        expect(excludeMode).toBe(0o666 & ~umask);
      }).pipe(Effect.provide(serviceLayer)),
  );

  it.effect(
    "detects user negations (including trailing-slash directory negations) and tracked obstructions",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* repoFixture();
        const excludes = yield* Excludes.GitSkillExcludes;

        // Uncovered path with no active block reports not-ignored.
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: [], slotsInUse: false },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toEqual({
          status: "ineffective",
          changed: false,
          blockPresent: false,
          blockDigest: null,
          name: STAGE_SLOT,
          obstruction: "not-ignored",
        });

        // Negation in .gitignore for a managed leaf.
        NodeFS.writeFileSync(fx.path.join(fx.repo, ".gitignore"), "!.agents/skills/review\n");
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toMatchObject({
          status: "ineffective",
          name: ".agents/skills/review",
          obstruction: "negated",
        });

        // Trailing-slash directory negation in .gitignore caught BEFORE the slot directory exists.
        NodeFS.writeFileSync(fx.path.join(fx.repo, ".gitignore"), "!.t3-skill-stage-*/\n");
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toMatchObject({
          status: "ineffective",
          name: STAGE_SLOT,
          obstruction: "not-ignored",
        });

        // Negation placed after our block inside info/exclude itself.
        NodeFS.unlinkSync(fx.path.join(fx.repo, ".gitignore"));
        NodeFS.appendFileSync(fx.excludeFile, "!/.agents/skills/review\n");
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toMatchObject({
          status: "ineffective",
          name: ".agents/skills/review",
          obstruction: "negated",
        });

        // Clear user negation and verify an unchanged sync now reports effective.
        const cleaned = NodeFS.readFileSync(fx.excludeFile, "utf8").replace(
          "!/.agents/skills/review\n",
          "",
        );
        NodeFS.writeFileSync(fx.excludeFile, cleaned);
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toMatchObject({ status: "effective", changed: false, blockPresent: true });

        // Tracked file at a reserved slot name reports tracked obstruction.
        const tracked = fx.path.join(fx.repo, ".t3-skill-quarantine-existing/SKILL.md");
        NodeFS.mkdirSync(fx.path.dirname(tracked), { recursive: true });
        NodeFS.writeFileSync(tracked, "tracked\n");
        git(fx.repo, "add", "-f", ".t3-skill-quarantine-existing/SKILL.md");

        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toMatchObject({
          status: "ineffective",
          name: ".t3-skill-quarantine-existing/SKILL.md",
          obstruction: "tracked",
        });

        // Tracked managed leaf and tracked swap slot also report tracked obstructions.
        git(fx.repo, "rm", "--cached", "-q", ".t3-skill-quarantine-existing/SKILL.md");
        const trackedSwap = fx.path.join(fx.repo, ".agents/skills/.t3-skill-swap-existing");
        NodeFS.mkdirSync(fx.path.dirname(trackedSwap), { recursive: true });
        NodeFS.writeFileSync(trackedSwap, "tracked swap\n");
        git(fx.repo, "add", "-f", ".agents/skills/.t3-skill-swap-existing");
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toMatchObject({
          status: "ineffective",
          name: ".agents/skills/.t3-skill-swap-existing",
          obstruction: "tracked",
        });
        git(fx.repo, "rm", "--cached", "-q", ".agents/skills/.t3-skill-swap-existing");
        NodeFS.unlinkSync(trackedSwap);

        const trackedLeaf = fx.path.join(fx.repo, ".agents/skills/review/SKILL.md");
        NodeFS.mkdirSync(fx.path.dirname(trackedLeaf), { recursive: true });
        NodeFS.writeFileSync(trackedLeaf, "tracked leaf\n");
        git(fx.repo, "add", "-f", ".agents/skills/review/SKILL.md");
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toMatchObject({
          status: "ineffective",
          name: ".agents/skills/review/SKILL.md",
          obstruction: "tracked",
        });

        // A HEAD-tracked path whose deletion is staged still obstructs (R-34).
        git(fx.repo, "rm", "--cached", "-q", ".agents/skills/review/SKILL.md");
        const headTracked = `${STAGE_SLOT}/SKILL.md`;
        NodeFS.mkdirSync(fx.path.join(fx.repo, STAGE_SLOT), { recursive: true });
        NodeFS.writeFileSync(fx.path.join(fx.repo, headTracked), "HEAD tracked content\n");
        git(fx.repo, "add", "-f", headTracked);
        git(fx.repo, "commit", "-q", "-m", "track stage slot in HEAD");
        git(fx.repo, "rm", "--cached", "-q", headTracked);
        NodeFS.writeFileSync(fx.path.join(fx.repo, headTracked), "local replacement\n");
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toMatchObject({
          status: "ineffective",
          name: headTracked,
          obstruction: "tracked",
        });
      }).pipe(Effect.provide(serviceLayer)),
  );

  it.effect("works on an unborn Git repository with no index file yet", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-c1-unborn-" }),
      );
      const emptyRepo = path.join(temp, "empty");
      NodeFS.mkdirSync(emptyRepo);
      git(emptyRepo, "init", "-q");
      const dotGit = yield* fs.realPath(path.join(emptyRepo, ".git"));
      expect(NodeFS.existsSync(path.join(dotGit, "index"))).toBe(false);

      const excludes = yield* Excludes.GitSkillExcludes;
      const target: Excludes.GitSkillExcludeTarget = {
        boundary: dirRecord(emptyRepo),
        git: { kind: "owned", commonDir: dirRecord(dotGit), gitDir: dirRecord(dotGit) },
      };
      expect(
        yield* excludes.sync({
          target,
          environmentId: ENV_A,
          rules: { managedLinkLeaves: ["review"], slotsInUse: true },
          verifyPaths: [STAGE_SLOT],
        }),
      ).toMatchObject({ status: "effective", changed: true, blockPresent: true });
      expect(NodeFS.existsSync(path.join(dotGit, "index"))).toBe(false);

      // Staging a reserved slot in an unborn repository still reports a tracked obstruction.
      const stagedSlot = `${STAGE_SLOT}/SKILL.md`;
      NodeFS.mkdirSync(path.join(emptyRepo, STAGE_SLOT), { recursive: true });
      NodeFS.writeFileSync(path.join(emptyRepo, stagedSlot), "staged in unborn repo\n");
      git(emptyRepo, "add", "-f", stagedSlot);
      expect(
        yield* excludes.sync({
          target,
          environmentId: ENV_A,
          rules: { managedLinkLeaves: ["review"], slotsInUse: true },
          verifyPaths: [STAGE_SLOT],
        }),
      ).toMatchObject({
        status: "ineffective",
        name: stagedSlot,
        obstruction: "tracked",
      });
    }).pipe(Effect.provide(serviceLayer)),
  );

  it.effect(
    "interleaves two environments and preserves every byte outside each environment's block",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* repoFixture();
        const excludes = yield* Excludes.GitSkillExcludes;
        const header = "# user header\r\n*.bak\r\n";
        const footer = "# user footer without newline";
        NodeFS.writeFileSync(fx.excludeFile, header);

        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["skill-a"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toMatchObject({ status: "effective", changed: true });

        NodeFS.appendFileSync(fx.excludeFile, footer);

        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_B,
            rules: { managedLinkLeaves: ["skill-b"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toMatchObject({ status: "effective", changed: true });

        const both = NodeFS.readFileSync(fx.excludeFile, "utf8");
        expect(both).toContain(`# BEGIN T3-SKILLS ${ENV_A}`);
        expect(both).toContain("/.agents/skills/skill-a");
        expect(both).toContain(`# BEGIN T3-SKILLS ${ENV_B}`);
        expect(both).toContain("/.agents/skills/skill-b");
        expect(both).toContain(header);
        expect(both).toContain(footer);

        // Updating env-a leaves env-b's block and user header/footer intact.
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["skill-a2"], slotsInUse: false },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toMatchObject({ status: "effective", changed: true });
        const afterUpdateA = NodeFS.readFileSync(fx.excludeFile, "utf8");
        expect(afterUpdateA).toContain("/.agents/skills/skill-a2");
        expect(afterUpdateA).not.toContain("/.agents/skills/skill-a\r\n");
        expect(afterUpdateA).toContain("/.agents/skills/skill-b");

        // Removing env-b leaves env-a and user content intact.
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_B,
            rules: { managedLinkLeaves: [], slotsInUse: false },
            verifyPaths: [],
          }),
        ).toMatchObject({ status: "effective", changed: true, blockPresent: false });
        const afterRemoveB = NodeFS.readFileSync(fx.excludeFile, "utf8");
        expect(afterRemoveB).not.toContain(`# BEGIN T3-SKILLS ${ENV_B}`);
        expect(afterRemoveB).toContain(`# BEGIN T3-SKILLS ${ENV_A}`);
        expect(afterRemoveB).toContain("/.agents/skills/skill-a2");
        expect(afterRemoveB.startsWith(header)).toBe(true);
      }).pipe(Effect.provide(serviceLayer)),
  );

  it.effect(
    "returns busy when another descriptor holds flock and unavailable when flock is unsupported",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const platform = yield* HostProcess.Platform;
        const architecture = yield* HostProcess.Architecture;
        const fx = yield* repoFixture();
        const excludes = yield* Excludes.GitSkillExcludes;
        const original = NodeFS.readFileSync(fx.excludeFile, "utf8");

        using holder = openSkillTreeNative(platform, architecture);
        const infoFd = holder.native.openRoot(fx.infoDir);
        try {
          holder.native.flock(infoFd, "exclusive-nonblocking");
          expect(
            yield* excludes.sync({
              target: fx.registeredTarget(),
              environmentId: ENV_A,
              rules: { managedLinkLeaves: ["review"], slotsInUse: true },
              verifyPaths: [STAGE_SLOT],
            }),
          ).toEqual({ status: "busy" });
          expect(NodeFS.readFileSync(fx.excludeFile, "utf8")).toBe(original);
          holder.native.flock(infoFd, "unlock");
        } finally {
          holder.native.close(infoFd);
        }

        // After unlock, retry succeeds.
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toMatchObject({ status: "effective", changed: true });

        // Unsupported flock reports typed unavailable without writing.
        const unsupportedFlock = nativeProbe((call, run) =>
          call.funcName === "flock"
            ? { value: -1, errnoCode: NodeOS.constants.errno.EOPNOTSUPP, errnoMessage: "ENOTSUP" }
            : run(),
        );
        expect(
          yield* excludes
            .sync({
              target: fx.registeredTarget(),
              environmentId: ENV_B,
              rules: { managedLinkLeaves: ["other"], slotsInUse: true },
              verifyPaths: [STAGE_SLOT],
            })
            .pipe(Effect.provideService(Excludes.LoadSkillTreeNative, unsupportedFlock)),
        ).toEqual({ status: "unavailable", changed: false, stage: "lock" });
        expect(NodeFS.readFileSync(fx.excludeFile, "utf8")).not.toContain(
          `# BEGIN T3-SKILLS ${ENV_B}`,
        );
      }).pipe(Effect.provide(serviceLayer)),
  );

  it.effect("releases flock and closes every descriptor before spawning hardened Git checks", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const platform = yield* HostProcess.Platform;
      const architecture = yield* HostProcess.Architecture;
      const fx = yield* repoFixture();

      // Configure hostile local hooks and fsmonitor that hardened Git reads must disable.
      git(fx.repo, "config", "core.fsmonitor", "/bin/false");
      git(fx.repo, "config", "core.hooksPath", fx.temp);

      const openDescriptors = new Set<number>();
      const trackingNative = nativeProbe((call, run) => {
        const result = run();
        if (result.value >= 0) {
          if (call.funcName === "openat" || call.funcName === "__openat") {
            openDescriptors.add(result.value);
          } else if (call.funcName === "close") {
            openDescriptors.delete(Number(call.paramsValue[0]));
          }
        }
        return result;
      });

      const observedOps: string[] = [];
      const layer = withVcsSpy((input, run) => {
        observedOps.push(input.operation);
        expect(openDescriptors.size).toBe(0);
        expect(input.args).toContain("core.fsmonitor=false");
        expect(input.args).toContain("core.hooksPath=/dev/null");
        expect(input.args).toContain("core.pager=cat");
        expect("GIT_CONFIG_GLOBAL" in (input.env ?? {})).toBe(false);
        expect("GIT_CONFIG_NOSYSTEM" in (input.env ?? {})).toBe(false);
        expect(input.env?.GIT_OPTIONAL_LOCKS).toBe("0");
        expect(input.env?.GIT_NO_LAZY_FETCH).toBe("1");
        expect(input.timeoutMs).toBe(5_000);
        expect(input.outputMode).toBe("error");

        // Prove flock on infoDir is NOT held when Git starts.
        using lib = openSkillTreeNative(platform, architecture);
        const fd = lib.native.openRoot(fx.infoDir);
        try {
          lib.native.flock(fd, "exclusive-nonblocking");
          lib.native.flock(fd, "unlock");
        } finally {
          lib.native.close(fd);
        }
        return run(input);
      });

      const result = yield* Effect.flatMap(Excludes.GitSkillExcludes, (service) =>
        service.sync({
          target: fx.registeredTarget(),
          environmentId: ENV_A,
          rules: { managedLinkLeaves: ["review"], slotsInUse: true },
          verifyPaths: [STAGE_SLOT],
        }),
      ).pipe(
        Effect.provide(layer),
        Effect.provideService(Excludes.LoadSkillTreeNative, trackingNative),
      );

      expect(result).toMatchObject({ status: "effective", changed: true });
      expect(observedOps).toEqual([
        "GitSkillExcludes.listTrackedPaths",
        "GitSkillExcludes.checkIgnore",
      ]);
      expect(openDescriptors.size).toBe(0);
    }),
  );

  it.effect(
    "honors global Git configuration when verifying ignore effectiveness on registered and linked checkouts",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* repoFixture();

        // Remove any local core.ignoreCase so Git falls back to the user's global configuration.
        git(fx.repo, "config", "core.ignoreCase", "false");
        git(fx.repo, "config", "--unset", "core.ignoreCase");

        const globalConfig = fx.path.join(fx.temp, "global.gitconfig");
        const xdgConfig = fx.path.join(fx.temp, "xdg");
        NodeFS.mkdirSync(fx.path.join(xdgConfig, "git"), { recursive: true });
        NodeFS.writeFileSync(globalConfig, "[core]\n\tignoreCase = true\n");

        const globalEnv = {
          GIT_CONFIG_GLOBAL: globalConfig,
          GIT_CONFIG_NOSYSTEM: "1",
          XDG_CONFIG_HOME: xdgConfig,
        };
        const layer = withVcsSpy((input, run) =>
          run({ ...input, env: { ...globalEnv, ...input.env } }),
        );

        for (const [cwd, target] of [
          [fx.repo, fx.registeredTarget()],
          [fx.worktree, fx.worktreeTarget()],
        ] as const) {
          NodeFS.writeFileSync(fx.path.join(cwd, ".gitignore"), `!/${STAGE_SLOT.toUpperCase()}/\n`);
          NodeFS.mkdirSync(fx.path.join(cwd, STAGE_SLOT), { recursive: true });
          NodeFS.writeFileSync(fx.path.join(cwd, STAGE_SLOT, "SKILL.md"), "slot payload\n");

          const outcome = yield* Effect.flatMap(Excludes.GitSkillExcludes, (service) =>
            service.sync({
              target,
              environmentId: ENV_A,
              rules: { managedLinkLeaves: [], slotsInUse: true },
              verifyPaths: [STAGE_SLOT],
            }),
          ).pipe(Effect.provide(layer));

          const status = NodeChildProcess.execFileSync(
            "git",
            ["-c", "core.hooksPath=/dev/null", "status", "--porcelain", "--untracked-files=all"],
            {
              cwd,
              encoding: "utf8",
              env: { ...process.env, ...globalEnv },
            },
          );
          expect(status).toContain(STAGE_SLOT);
          expect(outcome).toMatchObject({
            status: "ineffective",
            name: STAGE_SLOT,
            obstruction: "negated",
          });
        }
      }),
  );

  it.effect(
    "refuses mismatched proof identities and symlink, hard-link, directory, cross-device and oversize targets",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* repoFixture();
        const excludes = yield* Excludes.GitSkillExcludes;
        const decoyDir = fx.path.join(fx.temp, "decoy-dir");
        const decoyFile = fx.path.join(fx.temp, "decoy-file");
        NodeFS.mkdirSync(decoyDir);
        NodeFS.writeFileSync(decoyFile, "decoy-secret\n");
        const original = NodeFS.readFileSync(fx.excludeFile, "utf8");

        // 1. Mismatched boundary, commonDir, and worktree gitDir identities.
        const baseTarget = fx.registeredTarget();
        if (baseTarget.git.kind !== "owned") return;
        const wrongBoundary: Excludes.GitSkillExcludeTarget = {
          ...baseTarget,
          boundary: {
            ...baseTarget.boundary,
            identity: {
              dev: baseTarget.boundary.identity.dev,
              ino: baseTarget.boundary.identity.ino + 1n,
            },
          },
        };
        expect(
          yield* excludes.sync({
            target: wrongBoundary,
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toEqual({ status: "unavailable", changed: false, stage: "proof" });

        const wrongCommon: Excludes.GitSkillExcludeTarget = {
          ...baseTarget,
          git: {
            ...baseTarget.git,
            commonDir: {
              ...baseTarget.git.commonDir,
              identity: {
                dev: baseTarget.git.commonDir.identity.dev,
                ino: baseTarget.git.commonDir.identity.ino + 1n,
              },
            },
          },
        };
        expect(
          yield* excludes.sync({
            target: wrongCommon,
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toEqual({ status: "unavailable", changed: false, stage: "proof" });

        const wtBase = fx.worktreeTarget();
        if (wtBase.git.kind !== "owned") return;
        const wrongWtGitDir: Excludes.GitSkillExcludeTarget = {
          ...wtBase,
          git: {
            ...wtBase.git,
            gitDir: {
              ...wtBase.git.gitDir,
              identity: {
                dev: wtBase.git.gitDir.identity.dev,
                ino: wtBase.git.gitDir.identity.ino + 1n,
              },
            },
          },
        };
        expect(
          yield* excludes.sync({
            target: wrongWtGitDir,
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toEqual({ status: "unavailable", changed: false, stage: "proof" });
        expect(NodeFS.readFileSync(fx.excludeFile, "utf8")).toBe(original);

        // 2. info on another device (both fstat and fstatat report the mounted device; rejected before flock).
        const infoRealStat = NodeFS.lstatSync(fx.infoDir, { bigint: true });
        let lockedCrossDeviceInfo = false;
        const crossDeviceInfo = wrapNative((native) => ({
          ...native,
          stat: (fd) => {
            const st = native.stat(fd);
            return st.dev === infoRealStat.dev && st.ino === infoRealStat.ino
              ? { ...st, dev: st.dev + 1n }
              : st;
          },
          statAt: (fd, name) => {
            const st = native.statAt(fd, name);
            return st !== null && st.dev === infoRealStat.dev && st.ino === infoRealStat.ino
              ? { ...st, dev: st.dev + 1n }
              : st;
          },
          flock: (fd, mode) => {
            lockedCrossDeviceInfo = true;
            native.flock(fd, mode);
          },
        }));
        expect(
          yield* excludes
            .sync({
              target: fx.registeredTarget(),
              environmentId: ENV_A,
              rules: { managedLinkLeaves: ["review"], slotsInUse: true },
              verifyPaths: [STAGE_SLOT],
            })
            .pipe(Effect.provideService(Excludes.LoadSkillTreeNative, crossDeviceInfo)),
        ).toEqual({ status: "unavailable", changed: false, stage: "info-dir" });
        expect(lockedCrossDeviceInfo).toBe(false);
        expect(NodeFS.readFileSync(fx.excludeFile, "utf8")).toBe(original);

        // 3. exclude on another device.
        const crossDeviceExclude = wrapNative((native) => ({
          ...native,
          statAt: (fd, name) => {
            const st = native.statAt(fd, name);
            return name === "exclude" && st !== null ? { ...st, dev: st.dev + 1n } : st;
          },
        }));
        expect(
          yield* excludes
            .sync({
              target: fx.registeredTarget(),
              environmentId: ENV_A,
              rules: { managedLinkLeaves: ["review"], slotsInUse: true },
              verifyPaths: [STAGE_SLOT],
            })
            .pipe(Effect.provideService(Excludes.LoadSkillTreeNative, crossDeviceExclude)),
        ).toEqual({ status: "unavailable", changed: false, stage: "exclude-file" });

        // 4. exclude replaced by a symlink.
        NodeFS.unlinkSync(fx.excludeFile);
        NodeFS.symlinkSync(decoyFile, fx.excludeFile);
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toEqual({ status: "unavailable", changed: false, stage: "exclude-file" });
        expect(NodeFS.readFileSync(decoyFile, "utf8")).toBe("decoy-secret\n");

        // 5. exclude replaced by a hard link (nlink === 2).
        NodeFS.unlinkSync(fx.excludeFile);
        NodeFS.linkSync(decoyFile, fx.excludeFile);
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toEqual({ status: "unavailable", changed: false, stage: "exclude-file" });
        expect(NodeFS.readFileSync(decoyFile, "utf8")).toBe("decoy-secret\n");

        // 6. exclude replaced by a directory.
        NodeFS.unlinkSync(fx.excludeFile);
        NodeFS.mkdirSync(fx.excludeFile);
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toEqual({ status: "unavailable", changed: false, stage: "exclude-file" });
        expect(NodeFS.lstatSync(fx.excludeFile).isDirectory()).toBe(true);

        // 7. exclude exceeds SKILL_EXCLUDE_MAX_BYTES.
        NodeFS.rmdirSync(fx.excludeFile);
        NodeFS.writeFileSync(fx.excludeFile, Buffer.alloc(SKILL_EXCLUDE_MAX_BYTES + 1, 0x61));
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toEqual({ status: "unavailable", changed: false, stage: "exclude-file" });

        // 8. exclude swapped to a symlink between statAt and openFile (proves kernel O_NOFOLLOW rejects openat).
        NodeFS.writeFileSync(fx.excludeFile, original);
        let swappedExclude = false;
        let openExcludeReturn = 0;
        const swapExcludeOnOpen = nativeProbe((call, run) => {
          if (!swappedExclude && call.funcName === "openat" && call.paramsValue[1] === "exclude") {
            swappedExclude = true;
            NodeFS.unlinkSync(fx.excludeFile);
            NodeFS.symlinkSync(decoyFile, fx.excludeFile);
            const result = run();
            openExcludeReturn = result.value;
            return result;
          }
          return run();
        });
        expect(
          yield* excludes
            .sync({
              target: fx.registeredTarget(),
              environmentId: ENV_A,
              rules: { managedLinkLeaves: ["review"], slotsInUse: true },
              verifyPaths: [STAGE_SLOT],
            })
            .pipe(Effect.provideService(Excludes.LoadSkillTreeNative, swapExcludeOnOpen)),
        ).toEqual({ status: "unavailable", changed: false, stage: "exclude-file" });
        expect(swappedExclude).toBe(true);
        expect(openExcludeReturn).toBeLessThan(0);
        expect(NodeFS.readFileSync(decoyFile, "utf8")).toBe("decoy-secret\n");

        // 9. Duplicate/unbalanced delimiters in exclude.
        NodeFS.unlinkSync(fx.excludeFile);
        const brokenBody = `# BEGIN T3-SKILLS ${ENV_A}\n/.t3-skill-stage-*\n`;
        NodeFS.writeFileSync(fx.excludeFile, brokenBody);
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toEqual({ status: "unavailable", changed: false, stage: "parse" });
        expect(NodeFS.readFileSync(fx.excludeFile, "utf8")).toBe(brokenBody);

        // 10. Unsafe leftover temp (hard link, symlink, or directory) touches nothing.
        NodeFS.writeFileSync(fx.excludeFile, original);
        const validLeftover = fx.path.join(fx.infoDir, `${SKILL_EXCLUDE_TEMP_PREFIX}valid`);
        const badLeftover = fx.path.join(fx.infoDir, `${SKILL_EXCLUDE_TEMP_PREFIX}evil`);
        NodeFS.writeFileSync(validLeftover, "old\n");
        for (const kind of ["hard-link", "symlink", "directory"] as const) {
          if (kind === "hard-link") NodeFS.linkSync(decoyFile, badLeftover);
          else if (kind === "symlink") NodeFS.symlinkSync(decoyFile, badLeftover);
          else NodeFS.mkdirSync(badLeftover);

          expect(
            yield* excludes.sync({
              target: fx.registeredTarget(),
              environmentId: ENV_A,
              rules: { managedLinkLeaves: ["review"], slotsInUse: true },
              verifyPaths: [STAGE_SLOT],
            }),
          ).toEqual({ status: "unavailable", changed: false, stage: "leftover" });
          expect(NodeFS.existsSync(validLeftover)).toBe(true);
          if (kind === "directory") NodeFS.rmdirSync(badLeftover);
          else NodeFS.unlinkSync(badLeftover);
        }
        NodeFS.unlinkSync(validLeftover);

        // 11. info replaced by a symlink (proves kernel O_NOFOLLOW rejects openDirectory).
        const savedInfo = fx.path.join(fx.temp, "saved-info");
        NodeFS.renameSync(fx.infoDir, savedInfo);
        NodeFS.symlinkSync(decoyDir, fx.infoDir);
        let openInfoReturn = 0;
        const trackOpenInfo = nativeProbe((call, run) => {
          const result = run();
          if (call.funcName === "openat" && call.paramsValue[1] === "info") {
            openInfoReturn = result.value;
          }
          return result;
        });
        expect(
          yield* excludes
            .sync({
              target: fx.registeredTarget(),
              environmentId: ENV_A,
              rules: { managedLinkLeaves: ["review"], slotsInUse: true },
              verifyPaths: [STAGE_SLOT],
            })
            .pipe(Effect.provideService(Excludes.LoadSkillTreeNative, trackOpenInfo)),
        ).toEqual({ status: "unavailable", changed: false, stage: "info-dir" });
        expect(openInfoReturn).toBeLessThan(0);
        expect(NodeFS.readdirSync(decoyDir)).toEqual([]);

        // 12. info replaced by a regular file.
        NodeFS.unlinkSync(fx.infoDir);
        NodeFS.writeFileSync(fx.infoDir, "not a directory\n");
        expect(
          yield* excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toEqual({ status: "unavailable", changed: false, stage: "info-dir" });

        // Restore info and check .git replaced by symlink.
        NodeFS.unlinkSync(fx.infoDir);
        NodeFS.renameSync(savedInfo, fx.infoDir);
        const savedGit = fx.path.join(fx.temp, "saved-git");
        const targetBeforeGitSwap = fx.registeredTarget();
        NodeFS.renameSync(fx.commonDir, savedGit);
        NodeFS.symlinkSync(savedGit, fx.commonDir);
        expect(
          yield* excludes.sync({
            target: targetBeforeGitSwap,
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).toEqual({ status: "unavailable", changed: false, stage: "proof" });
        NodeFS.unlinkSync(fx.commonDir);
        NodeFS.renameSync(savedGit, fx.commonDir);
      }).pipe(Effect.provide(serviceLayer)),
  );

  it.effect(
    "recovers cleanly after a crash between temporary write and rename, and enforces the pre-rename recheck",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* repoFixture();
        const excludes = yield* Excludes.GitSkillExcludes;
        const original = "# untouched before crash\n*.tmp\n";
        NodeFS.writeFileSync(fx.excludeFile, original);

        // Simulate a kill between temp file write+sync and renameat.
        let seenTempName = "";
        const crashBeforeRename = nativeProbe((call, run) => {
          if (call.funcName === "renameat") {
            seenTempName = String(call.paramsValue[1]);
            return { value: -1, errnoCode: NodeOS.constants.errno.EIO, errnoMessage: "EIO" };
          }
          return run();
        });
        const crashed = yield* excludes
          .sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          })
          .pipe(Effect.provideService(Excludes.LoadSkillTreeNative, crashBeforeRename));
        expect(crashed).toEqual({ status: "unavailable", changed: false, stage: "write" });
        expect(seenTempName.startsWith(SKILL_EXCLUDE_TEMP_PREFIX)).toBe(true);
        expect(NodeFS.readFileSync(fx.excludeFile, "utf8")).toBe(original);
        expect(NodeFS.existsSync(fx.path.join(fx.infoDir, seenTempName))).toBe(true);

        // Next write removes the leftover temp file and succeeds cleanly.
        const recovered = yield* excludes.sync({
          target: fx.registeredTarget(),
          environmentId: ENV_A,
          rules: { managedLinkLeaves: ["review"], slotsInUse: true },
          verifyPaths: [STAGE_SLOT],
        });
        expect(recovered).toMatchObject({ status: "effective", changed: true, blockPresent: true });
        expect(NodeFS.existsSync(fx.path.join(fx.infoDir, seenTempName))).toBe(false);
        expect(
          NodeFS.readdirSync(fx.infoDir).filter((name) =>
            name.startsWith(SKILL_EXCLUDE_TEMP_PREFIX),
          ),
        ).toEqual([]);
        expect(NodeFS.readFileSync(fx.excludeFile, "utf8")).toContain(original);
        expect(NodeFS.readFileSync(fx.excludeFile, "utf8")).toContain("/.agents/skills/review");

        const afterTempCreateBeforeRecheck = (mutate: () => void) => {
          let createdTemp = false;
          let mutated = false;
          return {
            didMutate: () => mutated,
            load: wrapNative((native) => ({
              ...native,
              create: (dirFd, name, mode) => {
                createdTemp = true;
                return native.create(dirFd, name, mode);
              },
              statAt: (dirFd, name) => {
                if (createdTemp && !mutated) {
                  mutated = true;
                  mutate();
                }
                return native.statAt(dirFd, name);
              },
            })),
          };
        };

        // Pre-rename recheck rejects when exclude changes or info is swapped right before renameat.
        const beforeTamper = NodeFS.readFileSync(fx.excludeFile, "utf8");
        const tamperExcludeHook = afterTempCreateBeforeRecheck(() => {
          NodeFS.writeFileSync(fx.excludeFile, `${beforeTamper}# concurrent external edit\n`);
        });
        const tampered = yield* excludes
          .sync({
            target: fx.registeredTarget(),
            environmentId: ENV_B,
            rules: { managedLinkLeaves: ["second"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          })
          .pipe(Effect.provideService(Excludes.LoadSkillTreeNative, tamperExcludeHook.load));
        expect(tamperExcludeHook.didMutate()).toBe(true);
        expect(tampered).toEqual({ status: "unavailable", changed: false, stage: "write" });
        expect(NodeFS.readFileSync(fx.excludeFile, "utf8")).toContain(
          "# concurrent external edit\n",
        );
        expect(NodeFS.readFileSync(fx.excludeFile, "utf8")).not.toContain(
          `# BEGIN T3-SKILLS ${ENV_B}`,
        );

        const movedInfo = fx.path.join(fx.temp, "moved-info");
        const swapInfoHook = afterTempCreateBeforeRecheck(() => {
          NodeFS.renameSync(fx.infoDir, movedInfo);
          NodeFS.mkdirSync(fx.infoDir);
        });
        const swappedInfo = yield* excludes
          .sync({
            target: fx.registeredTarget(),
            environmentId: ENV_B,
            rules: { managedLinkLeaves: ["second"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          })
          .pipe(Effect.provideService(Excludes.LoadSkillTreeNative, swapInfoHook.load));
        expect(swapInfoHook.didMutate()).toBe(true);
        expect(swappedInfo).toEqual({ status: "unavailable", changed: false, stage: "write" });
        expect(NodeFS.readFileSync(fx.path.join(movedInfo, "exclude"), "utf8")).not.toContain(
          `# BEGIN T3-SKILLS ${ENV_B}`,
        );
        NodeFS.rmSync(fx.infoDir, { recursive: true, force: true });
        NodeFS.renameSync(movedInfo, fx.infoDir);
      }).pipe(Effect.provide(serviceLayer)),
  );

  it.effect("fails closed on unsafe index and Git output overflow", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* repoFixture();

      // Git output overflow fails closed during verification.
      const overflowLayer = withVcsSpy((input) =>
        Effect.fail(
          new VcsProcessOutputLimitError({
            operation: input.operation,
            command: input.command,
            cwd: input.cwd,
            argumentCount: input.args.length,
            stream: "stdout",
            maxBytes: 65_536,
            observedBytes: 70_000,
          }),
        ),
      );
      expect(
        yield* Effect.flatMap(Excludes.GitSkillExcludes, (service) =>
          service.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).pipe(Effect.provide(overflowLayer)),
      ).toEqual({ status: "unavailable", changed: true, stage: "verify" });

      // Unsafe index (symlink) returns unavailable during verification.
      const indexPath = fx.path.join(fx.commonDir, "index");
      const savedIndex = fx.path.join(fx.temp, "saved-index");
      NodeFS.renameSync(indexPath, savedIndex);
      NodeFS.symlinkSync(savedIndex, indexPath);
      expect(
        yield* Effect.flatMap(Excludes.GitSkillExcludes, (service) =>
          service.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["review"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        ).pipe(Effect.provide(serviceLayer)),
      ).toEqual({ status: "unavailable", changed: false, stage: "verify" });
      NodeFS.unlinkSync(indexPath);
      NodeFS.renameSync(savedIndex, indexPath);
    }),
  );

  it.effect(
    "returns typed no-git-directory for git: none, refuses invalid rules and reports unsupported platform",
    () =>
      Effect.gen(function* () {
        const fx = yield* repoFixture();
        const excludes = yield* Excludes.GitSkillExcludes;

        for (const reason of ["environment", "no-repository", "task-folder"] as const) {
          const noneTarget: Excludes.GitSkillExcludeTarget = {
            boundary: dirRecord(fx.repo),
            git: { kind: "none", reason },
          };
          expect(
            yield* excludes.sync({
              target: noneTarget,
              environmentId: ENV_A,
              rules: { managedLinkLeaves: ["review"], slotsInUse: true },
              verifyPaths: [STAGE_SLOT],
            }),
          ).toEqual({ status: "no-git-directory", reason });
        }

        // Invalid leaf, environmentId and verifyPath are refused before any disk write.
        const beforeBody = NodeFS.readFileSync(fx.excludeFile, "utf8");
        const badLeaf = yield* Effect.flip(
          excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: ["../escape"], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        );
        expect(badLeaf).toBeInstanceOf(Excludes.GitSkillExcludeInvalidRuleError);
        expect(badLeaf.field).toBe("managed-leaf");

        const badEnv = yield* Effect.flip(
          excludes.sync({
            target: fx.registeredTarget(),
            environmentId: EnvironmentId.make("bad env"),
            rules: { managedLinkLeaves: [], slotsInUse: true },
            verifyPaths: [STAGE_SLOT],
          }),
        );
        expect(badEnv.field).toBe("environment-id");

        const badVerify = yield* Effect.flip(
          excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: [], slotsInUse: true },
            verifyPaths: ["/leading-slash"],
          }),
        );
        expect(badVerify.field).toBe("verify-path");

        // Decomposed Unicode (NFD) leaf and verify path are refused without writing (R-35).
        const decomposed = "cafe\u0301";
        const nfdLeaf = yield* Effect.flip(
          excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: [decomposed], slotsInUse: true },
            verifyPaths: [`.agents/skills/${decomposed}`],
          }),
        );
        expect(nfdLeaf).toBeInstanceOf(Excludes.GitSkillExcludeInvalidRuleError);
        expect(nfdLeaf.field).toBe("managed-leaf");

        const nfdVerify = yield* Effect.flip(
          excludes.sync({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            rules: { managedLinkLeaves: [], slotsInUse: true },
            verifyPaths: [`.agents/skills/${decomposed}`],
          }),
        );
        expect(nfdVerify).toBeInstanceOf(Excludes.GitSkillExcludeInvalidRuleError);
        expect(nfdVerify.field).toBe("verify-path");
        expect(NodeFS.readFileSync(fx.excludeFile, "utf8")).toBe(beforeBody);

        // Unsupported platform returns typed unavailable without throwing.
        const unsupportedLoad: typeof openSkillTreeNative = () =>
          openSkillTreeNative("win32", "x64");
        expect(
          yield* excludes
            .sync({
              target: fx.registeredTarget(),
              environmentId: ENV_A,
              rules: { managedLinkLeaves: ["review"], slotsInUse: true },
              verifyPaths: [STAGE_SLOT],
            })
            .pipe(Effect.provideService(Excludes.LoadSkillTreeNative, unsupportedLoad)),
        ).toEqual({ status: "unavailable", changed: false, stage: "platform" });
      }).pipe(Effect.provide(serviceLayer)),
  );

  it.effect(
    "inspects exclude state read-only without creating info directory or attempting flock",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* repoFixture();
        const excludes = yield* Excludes.GitSkillExcludes;
        const platform = yield* HostProcess.Platform;
        const architecture = yield* HostProcess.Architecture;

        const failOnFlock = nativeProbe((call, run) => {
          if (call.funcName === "flock") {
            throw new Error("inspect must never attempt flock");
          }
          return run();
        });
        const inspectReadOnly = (input: Parameters<typeof excludes.inspect>[0]) =>
          excludes
            .inspect(input)
            .pipe(Effect.provideService(Excludes.LoadSkillTreeNative, failOnFlock));

        expect(
          yield* inspectReadOnly({
            target: {
              boundary: fx.registeredTarget().boundary,
              git: { kind: "none", reason: "no-repository" },
            },
            environmentId: ENV_A,
          }),
        ).toEqual({ status: "no-git-directory", reason: "no-repository" });

        // Missing info directory returns blockPresent: false without creating info/.
        NodeFS.rmSync(fx.infoDir, { recursive: true, force: true });
        expect(NodeFS.existsSync(fx.infoDir)).toBe(false);
        const missingInfo = yield* inspectReadOnly({
          target: fx.registeredTarget(),
          environmentId: ENV_A,
        });
        expect(missingInfo).toEqual({
          status: "ok",
          blockPresent: false,
          blockDigest: null,
          hasReservedSlotRules: false,
          managedLeaves: [],
        });
        expect(NodeFS.existsSync(fx.infoDir)).toBe(false);

        const synced = yield* excludes.sync({
          target: fx.registeredTarget(),
          environmentId: ENV_A,
          rules: { managedLinkLeaves: ["review", "my skill"], slotsInUse: true },
          verifyPaths: [STAGE_SLOT],
        });
        expect(synced.status).toBe("effective");
        if (synced.status !== "effective") return;

        // Hold an exclusive flock on info/ from an independent descriptor while inspecting read-only.
        const mtimeBefore = NodeFS.statSync(fx.excludeFile).mtimeMs;
        using holder = openSkillTreeNative(platform, architecture);
        const infoFd = holder.native.openRoot(fx.infoDir);
        try {
          holder.native.flock(infoFd, "exclusive-nonblocking");
          const inspected = yield* inspectReadOnly({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
            verifyPaths: [STAGE_SLOT],
          });
          expect(inspected).toEqual({
            status: "ok",
            blockPresent: true,
            blockDigest: synced.blockDigest,
            hasReservedSlotRules: true,
            managedLeaves: ["my skill", "review"],
            verification: { status: "effective" },
          });
        } finally {
          holder.native.flock(infoFd, "unlock");
          holder.native.close(infoFd);
        }
        expect(NodeFS.statSync(fx.excludeFile).mtimeMs).toBe(mtimeBefore);

        // Malformed block reports unavailable stage parse without editing exclude or locking.
        NodeFS.writeFileSync(fx.excludeFile, `# BEGIN T3-SKILLS ${ENV_A}\n/.t3-skill-stage-*\n`);
        expect(
          yield* inspectReadOnly({
            target: fx.registeredTarget(),
            environmentId: ENV_A,
          }),
        ).toEqual({ status: "unavailable", stage: "parse" });
      }).pipe(Effect.provide(serviceLayer)),
  );

  it.effect(
    "sync checks expectedPreimage under flock and conflicts on both different and identical external blocks (R-69)",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* repoFixture();
        const excludes = yield* Excludes.GitSkillExcludes;

        // First write a different block externally after caller observed no block.
        const externalOther = [
          `# BEGIN T3-SKILLS ${ENV_A}`,
          "/.t3-skill-stage-*",
          "/.t3-skill-quarantine-*",
          "/.agents/skills/.t3-skill-swap-*",
          "/.agents/skills/external-link",
          `# END T3-SKILLS ${ENV_A}`,
          "",
        ].join("\n");
        NodeFS.writeFileSync(fx.excludeFile, externalOther);

        const diffOutcome = yield* excludes.sync({
          target: fx.registeredTarget(),
          environmentId: ENV_A,
          rules: { managedLinkLeaves: [], slotsInUse: true },
          verifyPaths: [STAGE_SLOT],
          expectedPreimage: { blockPresent: false, blockDigest: null },
        });
        expect(diffOutcome.status).toBe("conflict");
        if (diffOutcome.status === "conflict") {
          expect(diffOutcome.changed).toBe(false);
          expect(diffOutcome.blockPresent).toBe(true);
        }
        expect(NodeFS.readFileSync(fx.excludeFile, "utf8")).toBe(externalOther);

        // Even when an external writer wrote the exact block we intended, expectedPreimage still conflicts.
        const externalExact = [
          `# BEGIN T3-SKILLS ${ENV_A}`,
          "/.t3-skill-stage-*",
          "/.t3-skill-quarantine-*",
          "/.agents/skills/.t3-skill-swap-*",
          `# END T3-SKILLS ${ENV_A}`,
          "",
        ].join("\n");
        NodeFS.writeFileSync(fx.excludeFile, externalExact);

        const exactOutcome = yield* excludes.sync({
          target: fx.registeredTarget(),
          environmentId: ENV_A,
          rules: { managedLinkLeaves: [], slotsInUse: true },
          verifyPaths: [STAGE_SLOT],
          expectedPreimage: { blockPresent: false, blockDigest: null },
        });
        expect(exactOutcome.status).toBe("conflict");
        if (exactOutcome.status === "conflict") {
          expect(exactOutcome.changed).toBe(false);
          expect(exactOutcome.blockPresent).toBe(true);
        }
        expect(NodeFS.readFileSync(fx.excludeFile, "utf8")).toBe(externalExact);
      }).pipe(Effect.provide(serviceLayer)),
  );
});
