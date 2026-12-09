// @effect-diagnostics-next-line nodeBuiltinImport:off -- Test fixtures spawn real worker children and inspect local disk state.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Test fixtures inspect modes and create temp directories synchronously.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { SkillOperationId, SkillOperationTargetIdentity } from "@t3tools/contracts/skillOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { sha256Digest } from "../library/libraryRevision.ts";
import {
  digestSkillFileDescriptors,
  SKILL_MATERIALIZATION_LIMITS as LIMITS,
} from "../library/librarySkillMaterializationPlan.ts";
import type {
  ParkTreeMove,
  ProvedParkEndpoints,
  ProvedParkParent,
  ProvedSetupParents,
  ProvedTarget,
} from "./SkillMutationTarget.ts";
import * as Tree from "./SkillMutationTree.ts";
import * as Worker from "./SkillMutationWorker.ts";
import * as WorkerMain from "./skillMutationWorkerMain.ts";
import {
  encodeSkillTreeArchive,
  SKILL_TREE_ARCHIVE_HEADER_BYTES,
  SKILL_TREE_ARCHIVE_MAX_BYTES,
  SKILL_TREE_ARCHIVE_MAX_FILE_BYTES,
  SKILL_TREE_ARCHIVE_VERSION,
  skillTreeArchiveRecordByteLength,
} from "./skillTreeArchive.ts";
import { openSkillTreeNative } from "./skillTreeNative.ts";
import { linkImage } from "./skillTreeObservation.ts";
import { parkIdentityReader, withoutParkBirthTime } from "./skillParkIdentity.fixture.ts";

const ABSENT = { kind: "absent" } as const;
const OP_1 = SkillOperationId.make("a".repeat(32));
const OP_2 = SkillOperationId.make("b".repeat(32));
const OP_3 = SkillOperationId.make("c".repeat(32));
const OP_4 = SkillOperationId.make("d".repeat(32));

const isPosixHost = Effect.all([HostProcess.Platform, HostProcess.Architecture]).pipe(
  Effect.map(([p, a]) => WorkerMain.isSupportedWorkerHost(p, a)),
);

const dirLocator = (dirPath: string) => {
  const stat = NodeFS.lstatSync(dirPath, { bigint: true });
  return { path: dirPath, identity: { dev: stat.dev, ino: stat.ino } };
};

const makeFixture = Effect.fn("SkillMutationWorker.testFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temp = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-worker-" }),
  );
  const root = path.join(temp, "checkout");
  const agents = path.join(root, ".agents");
  const parent = path.join(agents, "skills");
  NodeFS.mkdirSync(parent, { recursive: true });
  const dir = (pathname: string) => {
    const stat = NodeFS.lstatSync(pathname, { bigint: true });
    return { path: pathname, identity: { dev: stat.dev, ino: stat.ino } };
  };
  const proof = (leaf = "demo-skill"): ProvedTarget => {
    const location = path.join(parent, leaf);
    const stat = NodeFS.lstatSync(location, { bigint: true, throwIfNoEntry: false });
    return {
      rootKind: ".agents/skills",
      boundary: dir(root),
      parents: [dir(agents), dir(parent)],
      parent: dir(parent),
      leaf,
      entry:
        stat === undefined
          ? ABSENT
          : {
              kind: "present",
              type: stat.isSymbolicLink()
                ? "SymbolicLink"
                : stat.isDirectory()
                  ? "Directory"
                  : "File",
              identity: { dev: stat.dev, ino: stat.ino },
              ...(stat.isSymbolicLink() ? { linkTarget: NodeFS.readlinkSync(location) } : {}),
            },
      sourceDefinition: null,
      projectId: null,
      checkoutKey: null,
      git: { kind: "none", reason: "environment" },
      projectWideLink: "unavailable",
      operationClasses: ["filesystem"],
      targetIdentity: SkillOperationTargetIdentity.make(`target:${leaf}`),
      observedAt: "2026-01-01T00:00:00.000Z",
    };
  };
  const setupProof = (): ProvedSetupParents => ({
    boundary: dir(root),
    parents: [dir(agents), dir(parent)],
    targetIdentity: SkillOperationTargetIdentity.make("setup-target"),
  });
  return { root, parent, path, proof, setupProof };
});

const parkProofs = (fx: Effect.Success<ReturnType<typeof makeFixture>>, leaf = "demo-skill") => {
  const proof = fx.proof(leaf);
  const off = fx.path.join(fx.root, ".agents/skills-off");
  const parent: ProvedParkParent = {
    boundary: proof.boundary,
    parkedRoot: ".agents/skills-off",
    parkedParents: [proof.parents[0]!, NodeFS.existsSync(off) ? dirLocator(off) : null],
    observedAt: "a".repeat(64),
    targetIdentity: proof.targetIdentity,
  };
  const endpoints: ProvedParkEndpoints = {
    ...parent,
    leaf,
    destination: { kind: "environment" },
    originalRoot: proof.rootKind,
    originalParents: proof.parents,
    scope: "environment",
    locatorSeal: "b".repeat(64),
  };
  return { parent, endpoints, off };
};

const smallCopyPlan = () => {
  const skillBytes = Buffer.from("skill-body");
  const toolBytes = Buffer.from("#!/bin/sh\necho ok\n");
  return {
    files: [
      { path: "SKILL.md", bytes: new Uint8Array(skillBytes), executable: false },
      { path: "bin/run", bytes: new Uint8Array(toolBytes), executable: true },
    ],
    descriptorDigest: digestSkillFileDescriptors([
      ["SKILL.md", sha256Digest(skillBytes), skillBytes.byteLength, false],
      ["bin/run", sha256Digest(toolBytes), toolBytes.byteLength, true],
    ]),
  };
};

const maxCopyPlan = () => {
  const fileSize = LIMITS.maxTotalBytes / LIMITS.maxFiles;
  assert.strictEqual(fileSize, 65_536);
  const payload = new Uint8Array(fileSize);
  payload.fill(0x61);
  const digest = sha256Digest(payload);
  const files: Array<{
    readonly path: string;
    readonly bytes: Uint8Array;
    readonly executable: boolean;
  }> = [{ path: "SKILL.md", bytes: payload, executable: false }];
  const descriptors: Array<readonly [string, typeof digest, number, boolean]> = [
    ["SKILL.md", digest, fileSize, false],
  ];
  for (let i = 1; i < LIMITS.maxFiles; i += 1) {
    const filePath = `assets/file-${String(i).padStart(3, "0")}.txt`;
    files.push({ path: filePath, bytes: payload, executable: false });
    descriptors.push([filePath, digest, fileSize, false]);
  }
  assert.strictEqual(files.length, LIMITS.maxFiles);
  assert.strictEqual(files.length * fileSize, LIMITS.maxTotalBytes);
  return { files, descriptorDigest: digestSkillFileDescriptors(descriptors) };
};

const deepPathCopyPlan = () => {
  const payload = new Uint8Array([0x61]);
  const digest = sha256Digest(payload);
  const files: Array<{
    readonly path: string;
    readonly bytes: Uint8Array;
    readonly executable: boolean;
  }> = [];
  const descriptors: Array<readonly [string, typeof digest, number, boolean]> = [];
  const sharedLevels = Array.from(
    { length: LIMITS.maxDepth - 1 },
    (_, lvl) => `l${String(lvl + 1).padStart(2, "0")}-${"p".repeat(19)}`,
  );
  for (let i = 0; i < LIMITS.maxFiles; i += 1) {
    const branch = `b${String(i).padStart(3, "0")}-${"d".repeat(18)}`;
    const leaf = `file-${String(i).padStart(3, "0")}-${"x".repeat(12)}.txt`;
    const filePath = [branch, ...sharedLevels, leaf].join("/");
    assert.strictEqual(Buffer.byteLength(filePath, "utf8"), 409);
    files.push({ path: filePath, bytes: payload, executable: false });
    descriptors.push([filePath, digest, 1, false]);
  }
  return { files, descriptorDigest: digestSkillFileDescriptors(descriptors) };
};

const withNode = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(NodeServices.layer));

describe("SkillMutationWorker", () => {
  it.effect(
    "resolves source, bundled, Electron-as-Node, and SEA launch shapes with minimal env",
    () =>
      Effect.sync(() => {
        const source = Worker.resolveSkillMutationWorkerLaunch({
          executable: "/opt/node/bin/node",
          isExecutable: false,
          moduleUrl: "file:///workspace/apps/server/src/skills/SkillMutationWorker.ts",
        });
        assert.deepStrictEqual(source, {
          command: "/opt/node/bin/node",
          args: ["/workspace/apps/server/src/bin.ts", "__skill-mutation-worker"],
          cwd: "/",
          env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
        });

        const bundled = Worker.resolveSkillMutationWorkerLaunch({
          executable: "/opt/node/bin/node",
          isExecutable: false,
          moduleUrl: "file:///opt/t3/dist/bin.mjs",
        });
        assert.deepStrictEqual(bundled, {
          command: "/opt/node/bin/node",
          args: ["/opt/t3/dist/bin.mjs", "__skill-mutation-worker"],
          cwd: "/",
          env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
        });

        const electronAsNode = Worker.resolveSkillMutationWorkerLaunch({
          executable: "/Applications/T3.app/Contents/MacOS/T3",
          isExecutable: false,
          moduleUrl: "file:///Applications/T3.app/Contents/Resources/app/dist/bin.mjs",
        });
        assert.strictEqual(electronAsNode.command, "/Applications/T3.app/Contents/MacOS/T3");
        assert.deepStrictEqual(electronAsNode.args, [
          "/Applications/T3.app/Contents/Resources/app/dist/bin.mjs",
          "__skill-mutation-worker",
        ]);
        assert.strictEqual(electronAsNode.cwd, "/");
        assert.deepStrictEqual(electronAsNode.env, {
          ELECTRON_RUN_AS_NODE: "1",
          PATH: "/usr/bin:/bin",
        });

        const sea = Worker.resolveSkillMutationWorkerLaunch({
          executable: "/usr/local/bin/t3",
          isExecutable: true,
          moduleUrl: "file:///ignored/in/sea",
        });
        assert.deepStrictEqual(sea, {
          command: "/usr/local/bin/t3",
          args: ["__skill-mutation-worker"],
          cwd: "/",
          env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
        });
      }),
  );

  it.effect(
    "decodes jobs with allowlisted fields, drops unknown markers on envelope and entry, and unpools sliced Copy buffers",
    () =>
      withNode(
        Effect.gen(function* () {
          const fx = yield* makeFixture();
          const slab = new TextEncoder().encode("SECRET-PREFIX|payload|SECRET-SUFFIX");
          const slice = slab.subarray(14, 21);
          const rawProof = {
            ...fx.proof("strip-test"),
            entry: { kind: "absent", syntheticEntry: "drop" },
            sessionGrant: "never-send",
          } as ProvedTarget;
          const decoded = WorkerMain.decodeWorkerJob({
            op: "publishCopy",
            syntheticEnvelope: "drop",
            proof: rawProof,
            expected: { kind: "absent", extraExpected: "drop" },
            operationId: OP_1,
            plan: {
              descriptorDigest: sha256Digest("payload"),
              files: [{ path: "SKILL.md", bytes: slice, executable: false, extraFile: "drop" }],
            },
          });
          assert.isTrue(decoded.ok);
          if (decoded.ok && decoded.job.op === "publishCopy") {
            assert.deepStrictEqual(Object.keys(decoded.job).toSorted(), [
              "expected",
              "op",
              "operationId",
              "plan",
              "proof",
            ]);
            assert.deepStrictEqual(Object.keys(decoded.job.proof).toSorted(), [
              "boundary",
              "entry",
              "leaf",
              "parent",
              "parents",
              "rootKind",
              "sourceDefinition",
            ]);
            assert.deepStrictEqual(Object.keys(decoded.job.proof.entry), ["kind"]);
            assert.deepStrictEqual(Object.keys(decoded.job.expected), ["kind"]);
            assert.isTrue("files" in decoded.job.plan);
            if ("files" in decoded.job.plan) {
              assert.deepStrictEqual(Object.keys(decoded.job.plan.files[0]!).toSorted(), [
                "bytes",
                "executable",
                "path",
              ]);
              const sentBytes = decoded.job.plan.files[0]!.bytes;
              assert.strictEqual(new TextDecoder().decode(sentBytes), "payload");
              assert.strictEqual(sentBytes.byteOffset, 0);
              assert.strictEqual(sentBytes.buffer.byteLength, 7);
            }
          }

          // Reply decoders drop unknown fields on envelopes and values and enforce the derived reply budget.
          const decodedMsg = WorkerMain.decodeWorkerMessage({
            type: "result",
            id: 1,
            copyMaskProbes: 1,
            ok: true,
            value: { kind: "absent" },
            extraReplyField: "drop",
          });
          assert.strictEqual(decodedMsg._tag, "Some");
          if (decodedMsg._tag === "Some") {
            assert.deepStrictEqual(Object.keys(decodedMsg.value).toSorted(), [
              "copyMaskProbes",
              "id",
              "ok",
              "type",
              "value",
            ]);
          }
          const decodedVal = WorkerMain.decodeWorkerResult("observe", {
            kind: "absent",
            extraValueField: "drop",
          });
          assert.strictEqual(decodedVal._tag, "Some");
          if (decodedVal._tag === "Some") {
            assert.deepStrictEqual(Object.keys(decodedVal.value), ["kind"]);
          }
          assert.isAbove(WorkerMain.SKILL_WORKER_MAX_REPLY_BYTES, 10 * 1024 * 1024);
        }),
      ),
  );

  it.effect("refuses unsupported hosts with typed unsupported and zero spawns", () =>
    withNode(
      Effect.gen(function* () {
        const fx = yield* makeFixture();
        let spawns = 0;
        const checkUnsupported = (platform: NodeJS.Platform, arch: NodeJS.Architecture) =>
          Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            const copyErr = yield* Effect.flip(
              worker.publishCopy(fx.proof("win-copy"), ABSENT, OP_1, smallCopyPlan()),
            );
            const captureErr = yield* Effect.flip(
              worker.captureTree(fx.proof("win-copy"), {
                directory: dirLocator(fx.root),
                fileName: "out.t3sa",
              }),
            );
            const publishArchiveErr = yield* Effect.flip(
              worker.publishArchive(fx.proof("win-copy"), ABSENT, OP_1, {
                directory: dirLocator(fx.root),
                fileName: "in.t3sa",
                sha256: sha256Digest("x"),
                byteLength: 30,
              }),
            );
            const obsErr = yield* Effect.flip(worker.observe(fx.proof("win-copy")));
            const listErr = yield* Effect.flip(
              worker.dispatch({ op: "listLeftovers", proof: fx.proof("win-copy") }),
            );
            assert.strictEqual(copyErr.reason, "unsupported");
            assert.strictEqual(captureErr.reason, "unsupported");
            assert.strictEqual(publishArchiveErr.reason, "unsupported");
            assert.strictEqual(obsErr.reason, "unsupported");
            assert.strictEqual(listErr.reason, "unsupported");
            assert.deepStrictEqual(
              [
                copyErr.unsent,
                captureErr.unsent,
                publishArchiveErr.unsent,
                obsErr.unsent,
                listErr.unsent,
              ],
              [true, true, true, true, true],
            );
          }).pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(HostProcess.Platform, platform),
            Effect.provideService(HostProcess.Architecture, arch),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              onEvent: (e) => {
                if (e.type === "spawn") spawns += 1;
              },
            }),
          );

        yield* checkUnsupported("win32", "x64");
        yield* checkUnsupported("linux", "ia32");
        assert.strictEqual(spawns, 0);
        assert.isFalse(NodeFS.existsSync(fx.path.join(fx.parent, "win-copy")));
      }),
    ),
  );

  it.live(
    "publishes max 512-file / 32 MiB Copy off-loop with main-loop progress, reuses child and single umask sample, and observes all job shapes",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fxWorker = yield* makeFixture();
          const fxControl = yield* makeFixture();
          const events: Array<Worker.SkillMutationWorkerEvent> = [];
          const plan = maxCopyPlan();
          const small = smallCopyPlan();
          const expectedMask = Number.parseInt(
            NodeChildProcess.execFileSync("/bin/sh", ["-c", "umask"], { encoding: "utf8" }).trim(),
            8,
          );

          let workerTurns = 0;
          let loopHandle: ReturnType<typeof setImmediate> | null = null;
          const pumpLoop = () => {
            workerTurns += 1;
            loopHandle = setImmediate(pumpLoop);
          };
          const stopLoop = () => {
            if (loopHandle !== null) {
              clearImmediate(loopHandle);
              loopHandle = null;
            }
          };

          const workerScope = yield* Scope.make();
          const workerContext = yield* Layer.buildWithScope(
            Layer.fresh(Worker.layer).pipe(
              Layer.provide(
                Layer.succeed(Worker.SkillMutationWorkerConfig, {
                  onEvent: (event) => {
                    events.push(event);
                    if (event.type === "started" && event.id === 1) {
                      loopHandle = setImmediate(pumpLoop);
                    } else if (event.type === "settled" && event.id === 1) {
                      stopLoop();
                    }
                  },
                }),
              ),
            ),
            workerScope,
          );
          const worker = Context.get(workerContext, Worker.SkillMutationWorker);

          // Lazy spawn: constructing the worker layer spawns nothing until the first job.
          assert.lengthOf(events, 0);
          const parentProbesBefore = Tree.getCopyMaskProbeCount();

          // Job 1: max-size 512-file / 32 MiB Copy on real child.
          const maxImage = yield* worker
            .publishCopy(fxWorker.proof("max-copy"), ABSENT, OP_1, plan)
            .pipe(Effect.ensuring(Effect.sync(stopLoop)));
          assert.strictEqual(maxImage.descriptorDigest, plan.descriptorDigest);
          assert.strictEqual(
            maxImage.entries.filter((entry) => entry.kind === "file").length,
            LIMITS.maxFiles,
          );
          assert.isAbove(workerTurns, 0);
          assert.strictEqual(Tree.getCopyMaskProbeCount(), parentProbesBefore);

          const spawnEvents = events.filter((e) => e.type === "spawn");
          assert.lengthOf(spawnEvents, 1);
          const firstPid = spawnEvents[0]!.pid;
          assert.strictEqual(spawnEvents[0]!.copyMaskProbes, 1);
          assert.strictEqual(spawnEvents[0]!.launch?.cwd, "/");
          assert.deepStrictEqual(spawnEvents[0]!.launch?.env, {
            ELECTRON_RUN_AS_NODE: "1",
            PATH: "/usr/bin:/bin",
          });

          // In-parent control: exact same 512-file / 32 MiB Copy directly via SkillMutationTree yields 0 turns.
          let controlTurns = 0;
          let controlScheduled = false;
          let controlHandle: ReturnType<typeof setImmediate> | null = null;
          const controlImage = yield* Effect.flatMap(Tree.SkillMutationTree, (tree) =>
            tree.publishCopy(fxControl.proof("max-copy"), ABSENT, OP_1, plan),
          ).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (controlHandle !== null) {
                  clearImmediate(controlHandle);
                  controlHandle = null;
                }
              }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                if (controlHandle !== null) {
                  clearImmediate(controlHandle);
                  controlHandle = null;
                }
              }),
            ),
            Effect.provide(Tree.layer),
            Effect.provideService(Tree.SkillCopyMask, expectedMask),
            Effect.provideService(
              Tree.BeforeSkillTreeAction,
              Effect.sync(() => {
                if (!controlScheduled) {
                  controlScheduled = true;
                  controlHandle = setImmediate(() => {
                    controlTurns += 1;
                  });
                }
              }),
            ),
          );
          assert.strictEqual(controlImage.descriptorDigest, plan.descriptorDigest);
          assert.strictEqual(controlTurns, 0);

          // Job 2: observe the published max Copy on the same child.
          const observed = yield* worker.observe(fxWorker.proof("max-copy"));
          assert.strictEqual(observed.kind, "tree-summary");
          if (observed.kind === "tree-summary") {
            assert.strictEqual(observed.descriptorDigest, plan.descriptorDigest);
          }

          // Job 3: second publishCopy reuses the same child PID and exact same single umask sample.
          const secondImage = yield* worker.publishCopy(
            fxWorker.proof("second-copy"),
            ABSENT,
            OP_2,
            small,
          );
          assert.strictEqual(secondImage.descriptorDigest, small.descriptorDigest);
          assert.deepStrictEqual(
            secondImage.entries.map(({ path, mode }) => [path, mode & 0o777]),
            [
              ["", 0o777 & ~expectedMask],
              ["SKILL.md", 0o666 & ~expectedMask],
              ["bin", 0o777 & ~expectedMask],
              ["bin/run", 0o777 & ~expectedMask],
            ],
          );

          // Exercise remaining typed job shapes (listLeftovers, quarantine, restore, discard) on the same child.
          const leftovers = yield* worker.dispatch({
            op: "listLeftovers",
            proof: fxWorker.setupProof(),
          });
          assert.deepStrictEqual(leftovers, []);

          const secondPreimage = {
            identity: secondImage.identity,
            digest: secondImage.digest,
          };
          const quarantined = yield* worker.quarantine(
            fxWorker.proof("second-copy"),
            secondPreimage,
            OP_3,
          );
          assert.strictEqual(quarantined.kind, "tree-summary");
          const slotsAfterQuarantine = yield* worker.dispatch({
            op: "listLeftovers",
            proof: fxWorker.setupProof(),
          });
          assert.deepStrictEqual(slotsAfterQuarantine, [{ kind: "quarantine", operationId: OP_3 }]);

          const quarantinePath = fxWorker.path.join(fxWorker.root, `.t3-skill-quarantine-${OP_3}`);
          const { birthtimeNs } = NodeFS.lstatSync(quarantinePath, { bigint: true });
          if (birthtimeNs !== 0n || quarantined.identity.birthtimeNs !== undefined) {
            assert.strictEqual(quarantined.identity.birthtimeNs, birthtimeNs);
            const wrongBirth = yield* Effect.flip(
              worker.restore(fxWorker.proof("second-copy"), ABSENT, OP_3, {
                identity: {
                  ...quarantined.identity,
                  birthtimeNs: birthtimeNs + 1n,
                },
                digest: quarantined.digest,
              }),
            );
            assert.strictEqual(wrongBirth.reason, "conflict");
          }

          const restored = yield* worker.restore(fxWorker.proof("second-copy"), ABSENT, OP_3, {
            identity: quarantined.identity,
            digest: quarantined.digest,
          });
          assert.strictEqual(restored.kind, "tree-summary");

          const reQuarantined = yield* worker.quarantine(
            fxWorker.proof("second-copy"),
            {
              identity: restored.identity,
              digest: restored.digest,
            },
            OP_4,
          );
          const discarded = yield* worker.dispatch({
            op: "discard",
            proof: fxWorker.setupProof(),
            expected: {
              identity: reQuarantined.identity,
              digest: reQuarantined.digest,
            },
            operationId: OP_4,
          });
          assert.deepStrictEqual(discarded, ABSENT);

          // Still one single spawned process and one single umask probe across every job.
          assert.lengthOf(
            events.filter((e) => e.type === "spawn"),
            1,
          );
          const settledEvents = events.filter((e) => e.type === "settled");
          assert.isAbove(settledEvents.length, 3);
          for (const ev of settledEvents) {
            assert.strictEqual(ev.pid, firstPid);
            assert.strictEqual(ev.copyMaskProbes, 1);
          }
          assert.strictEqual(Tree.getCopyMaskProbeCount(), parentProbesBefore);

          // Closing the server scope disconnects and exits the spawned child cleanly.
          yield* Scope.close(workerScope, Exit.void);
          const exitEvents = events.filter((e) => e.type === "exit");
          assert.lengthOf(exitEvents, 1);
          assert.strictEqual(exitEvents[0]!.pid, firstPid);
          assert.strictEqual(exitEvents[0]!.code, 0);
        }),
      ),
  );

  it.live(
    "settles with worker-lost without resending when the child is killed mid-job, then spawns fresh for the next job",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* makeFixture();
          const events: Array<Worker.SkillMutationWorkerEvent> = [];
          let killedPid = -1;

          yield* Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            const failure = yield* Effect.flip(
              worker.publishCopy(fx.proof("killed-copy"), ABSENT, OP_1, maxCopyPlan()),
            );
            assert.strictEqual(failure.reason, "worker-lost");
            assert.isAbove(killedPid, 0);

            // The killed job was dispatched exactly once and never resent (disk state is unknown until observed).
            assert.lengthOf(
              events.filter((e) => e.type === "dispatched"),
              1,
            );
            assert.lengthOf(
              events.filter((e) => e.type === "spawn"),
              1,
            );

            // Next job starts a fresh child with a different PID and succeeds.
            const recovered = yield* worker.publishCopy(
              fx.proof("after-kill"),
              ABSENT,
              OP_2,
              smallCopyPlan(),
            );
            assert.strictEqual(recovered.kind, "tree");
            const spawns = events.filter((e) => e.type === "spawn");
            assert.lengthOf(spawns, 2);
            assert.notStrictEqual(spawns[1]!.pid, killedPid);
          }).pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              onEvent: (event) => {
                events.push(event);
                if (event.type === "started" && killedPid < 0) {
                  killedPid = event.pid;
                  process.kill(killedPid, "SIGKILL");
                }
              },
            }),
          );
        }),
      ),
  );

  it.effect(
    "reuses a busy worker, resets its idle deadline, and respawns after a clean idle exit",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* makeFixture();
          const executable = yield* HostProcess.ExecutablePath;
          const started = yield* Deferred.make<number>();
          const idleExit = yield* Deferred.make<Worker.SkillMutationWorkerEvent>();
          const events: Worker.SkillMutationWorkerEvent[] = [];
          let kills = 0;
          yield* Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            const observe = worker.observe(fx.proof("idle"));
            const spawns = () => events.filter((event) => event.type === "spawn");
            assert.deepStrictEqual(yield* observe, ABSENT);
            assert.deepStrictEqual(yield* observe, ABSENT);
            assert.lengthOf(spawns(), 1);

            yield* TestClock.adjust(Duration.millis(999));
            const inFlight = yield* Effect.forkChild(observe, { startImmediately: true });
            const pid = yield* Deferred.await(started);
            yield* TestClock.adjust(Duration.millis(1));
            process.kill(pid, "SIGUSR2");
            assert.deepStrictEqual(yield* Fiber.join(inFlight), ABSENT);

            yield* TestClock.adjust(Duration.millis(999));
            assert.deepStrictEqual(yield* observe, ABSENT);
            assert.lengthOf(spawns(), 1);

            yield* TestClock.adjust(Duration.millis(1_000));
            assert.deepStrictEqual(yield* Deferred.await(idleExit), {
              type: "exit",
              pid,
              code: 0,
              signal: null,
            });
            assert.strictEqual(kills, 0);
            assert.deepStrictEqual(yield* observe, ABSENT);
            assert.lengthOf(spawns(), 2);
          }).pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              idleTimeoutMs: 1_000,
              launch: () => ({
                command: executable,
                args: [
                  "-e",
                  `
                    process.send({ type: "ready", copyMaskProbes: 1 });
                    process.on("message", ({ id }) => {
                      const reply = () => process.send({
                        type: "result", id, ok: true, value: { kind: "absent" }, copyMaskProbes: 1,
                      });
                      if (id !== 3) return reply();
                      process.once("SIGUSR2", reply);
                      process.send({ type: "started", id });
                    });
                    process.once("disconnect", () => process.exit(0));
                  `,
                ],
                cwd: "/",
                env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
              }),
              onEvent: (event) => {
                events.push(event);
                if (event.type === "started" && event.id === 3) {
                  Deferred.doneUnsafe(started, Exit.succeed(event.pid));
                }
                if (event.type === "exit") Deferred.doneUnsafe(idleExit, Exit.succeed(event));
              },
              killChild: (child) => {
                kills += 1;
                child.kill("SIGKILL");
              },
            }),
          );
        }),
      ),
  );

  it.effect(
    "settles with worker-lost on lost reply or bad correlation id and drives shutdown deadline with the controlled clock",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* makeFixture();
          const executable = yield* HostProcess.ExecutablePath;
          const customChild = (script: string): Worker.SkillMutationWorkerLaunchSpec => ({
            command: executable,
            args: ["-e", script],
            cwd: "/",
            env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
          });

          // 1. Child disconnects after started without sending a result.
          const disconnectEvents: Array<Worker.SkillMutationWorkerEvent> = [];
          yield* Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            const err = yield* Effect.flip(worker.observe(fx.proof("disconnect-case")));
            assert.strictEqual(err.reason, "worker-lost");
            assert.lengthOf(
              disconnectEvents.filter((e) => e.type === "dispatched"),
              1,
            );
          }).pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              launch: () =>
                customChild(
                  `process.send({type:"ready",copyMaskProbes:1});process.on("message",(m)=>{process.send({type:"started",id:m.id},()=>process.disconnect());});`,
                ),
              onEvent: (e) => disconnectEvents.push(e),
            }),
          );

          // 2. Child replies with mismatched correlation id -> worker-lost and never resent.
          const badIdEvents: Array<Worker.SkillMutationWorkerEvent> = [];
          yield* Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            const err = yield* Effect.flip(worker.observe(fx.proof("bad-id-case")));
            assert.strictEqual(err.reason, "worker-lost");
            assert.lengthOf(
              badIdEvents.filter((e) => e.type === "dispatched"),
              1,
            );
          }).pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              launch: () =>
                customChild(
                  `process.send({type:"ready",copyMaskProbes:1});process.on("message",()=>{process.send({type:"result",id:999,ok:true,value:{kind:"absent"},copyMaskProbes:1});});`,
                ),
              onEvent: (e) => badIdEvents.push(e),
            }),
          );

          // 3. Scope close while a job is stuck in flight is driven by the started barrier and TestClock.
          const hungStarted = yield* Deferred.make<void>();
          const hungEvents: Array<Worker.SkillMutationWorkerEvent> = [];
          const scope = yield* Scope.make();
          const hungContext = yield* Layer.buildWithScope(
            Layer.fresh(Worker.layer).pipe(
              Layer.provide(
                Layer.succeed(Worker.SkillMutationWorkerConfig, {
                  launch: () =>
                    customChild(
                      `process.send({type:"ready",copyMaskProbes:1});process.on("message",(m)=>{process.send({type:"started",id:m.id});});`,
                    ),
                  onEvent: (e) => {
                    hungEvents.push(e);
                    if (e.type === "started") Deferred.doneUnsafe(hungStarted, Exit.void);
                  },
                }),
              ),
            ),
            scope,
          );
          const hungWorker = Context.get(hungContext, Worker.SkillMutationWorker);
          const fiber = yield* Effect.forkChild(Effect.flip(hungWorker.observe(fx.proof("hung"))), {
            startImmediately: true,
          });
          yield* Deferred.await(hungStarted);
          const closeFiber = yield* Effect.forkChild(Scope.close(scope, Exit.void), {
            startImmediately: true,
          });
          yield* TestClock.adjust(Duration.millis(4_999));
          assert.isUndefined(fiber.pollUnsafe());
          yield* TestClock.adjust(Duration.millis(1));
          yield* Fiber.join(closeFiber);
          const hungErr = yield* Fiber.join(fiber);
          assert.strictEqual(hungErr.reason, "worker-lost");
          const exitEvent = hungEvents.find((e) => e.type === "exit");
          assert.isDefined(exitEvent);
          assert.strictEqual(exitEvent?.signal, "SIGKILL");
        }),
      ),
  );

  it.live.each(["placeLink", "replaceLink", "removeLink", "observeLink"] as const)(
    "round-trips %s through the real worker",
    (op) =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* makeFixture();
          const location = fx.path.join(fx.parent, "demo-skill");
          const original = fx.path.join(fx.root, "original");
          const successor = fx.path.join(fx.root, "successor");
          const worker = yield* Worker.SkillMutationWorker;
          const expectLink = (target: string) => {
            const { dev, ino } = NodeFS.lstatSync(location, { bigint: true });
            assert.strictEqual(NodeFS.readlinkSync(location), target);
            return { kind: "link", target, identity: { dev, ino } } as const;
          };

          if (op === "placeLink") {
            const placed = yield* worker.placeLink(fx.proof(), ABSENT, original);
            expect(placed).toMatchObject(expectLink(original));
            assert.strictEqual(
              linkImage(placed),
              `link:${sha256Digest(original).slice("sha256:".length)}`,
            );
          } else {
            NodeFS.symlinkSync(original, location);
            const expected = expectLink(original);
            if (op === "observeLink") {
              const observed = yield* worker.observeLink(fx.proof());
              expect(observed).toMatchObject(expected);
              const swap = fx.path.join(fx.parent, `.t3-skill-swap-${OP_1}`);
              NodeFS.mkdirSync(swap);
              const { dev, ino } = NodeFS.lstatSync(swap, { bigint: true });
              expect(
                yield* worker.observeLink(fx.proof(), { kind: "swap", operationId: OP_1 }),
              ).toMatchObject({ kind: "directory", identity: { dev, ino } });
            } else if (op === "replaceLink") {
              const replaced = yield* worker.replaceLink(fx.proof(), expected, successor, OP_1);
              expect(replaced).toMatchObject(expectLink(successor));
              assert.deepStrictEqual(NodeFS.readdirSync(fx.parent), ["demo-skill"]);
            } else {
              const removed = yield* worker.removeLink(fx.proof(), expected);
              assert.deepStrictEqual(removed, ABSENT);
              assert.strictEqual(linkImage(removed), "absent");
              assert.deepStrictEqual(NodeFS.readdirSync(fx.parent), []);
            }
          }
        }).pipe(Effect.provide(Layer.fresh(Worker.layer))),
      ),
  );

  it.live("refuses oversized jobs in the parent before spawn and in the real child over IPC", () =>
    withNode(
      Effect.gen(function* () {
        if (!(yield* isPosixHost)) return;
        const fx = yield* makeFixture();
        let spawns = 0;

        // Parent-side checks refuse before spawning any child.
        yield* Effect.gen(function* () {
          const worker = yield* Worker.SkillMutationWorker;
          const longLiteral = "/" + "é".repeat(2048);
          const expected = {
            kind: "link",
            target: longLiteral,
            identity: { dev: 1n, ino: 2n },
          } as const;
          for (const rejected of [
            Effect.flip(worker.placeLink(fx.proof(), ABSENT, longLiteral)),
            Effect.flip(
              worker.replaceLink(fx.proof(), { ...expected, target: "/prior" }, longLiteral, OP_1),
            ),
            Effect.flip(worker.replaceLink(fx.proof(), expected, "/next", OP_1)),
            Effect.flip(worker.removeLink(fx.proof(), expected)),
          ]) {
            const error = yield* rejected;
            assert.strictEqual(error.reason, "message-too-large");
            assert.strictEqual(error.unsent, true);
          }
          const tooManyFiles = Array.from({ length: LIMITS.maxFiles + 1 }, (_, i) => ({
            path: `f-${i}.txt`,
            bytes: new Uint8Array([1]),
            executable: false,
          }));
          assert.strictEqual(
            (yield* Effect.flip(
              worker.publishCopy(fx.proof("too-many"), ABSENT, OP_1, {
                descriptorDigest: sha256Digest("x"),
                files: tooManyFiles,
              }),
            )).reason,
            "message-too-large",
          );
          assert.strictEqual(
            (yield* Effect.flip(
              worker.publishCopy(fx.proof("too-big-file"), ABSENT, OP_1, {
                descriptorDigest: sha256Digest("x"),
                files: [
                  {
                    path: "SKILL.md",
                    bytes: new Uint8Array(LIMITS.maxFileBytes + 1),
                    executable: false,
                  },
                ],
              }),
            )).reason,
            "message-too-large",
          );
          assert.strictEqual(
            (yield* Effect.flip(
              worker.publishCopy(fx.proof("too-big-total"), ABSENT, OP_1, {
                descriptorDigest: sha256Digest("x"),
                files: Array.from({ length: 5 }, (_, i) => ({
                  path: `chunk-${i}.bin`,
                  bytes: new Uint8Array(LIMITS.maxFileBytes),
                  executable: false,
                })),
              }),
            )).reason,
            "message-too-large",
          );
          const hugeMetaProof = {
            ...fx.proof("huge-meta"),
            extraBlob: "x".repeat(WorkerMain.SKILL_WORKER_MAX_METADATA_BYTES + 1),
          } as ProvedTarget;
          const hugeMetaError = yield* Effect.flip(worker.observe(hugeMetaProof));
          assert.deepStrictEqual(
            { reason: hugeMetaError.reason, unsent: hugeMetaError.unsent },
            { reason: "message-too-large", unsent: true },
          );
          assert.strictEqual(
            (yield* Effect.flip(
              worker.dispatch({
                op: "observe",
                proof: fx.setupProof(),
                slot: { kind: "swap", operationId: OP_1 } as unknown as {
                  kind: "stage";
                  operationId: typeof OP_1;
                },
              }),
            )).reason,
            "invalid-job",
          );
        }).pipe(
          Effect.provide(Layer.fresh(Worker.layer)),
          Effect.provideService(Worker.SkillMutationWorkerConfig, {
            onEvent: (e) => {
              if (e.type === "spawn") spawns += 1;
            },
          }),
        );
        assert.strictEqual(spawns, 0);

        // Direct IPC check against the real child proves the child enforces bounds independently.
        const executable = yield* HostProcess.ExecutablePath;
        const isExecutable = yield* HostProcess.IsExecutable;
        const launch = Worker.resolveSkillMutationWorkerLaunch({ executable, isExecutable });
        const childReply = yield* Effect.promise(
          () =>
            new Promise<WorkerMain.SkillMutationWorkerMessage>((resolve, reject) => {
              const child = NodeChildProcess.spawn(launch.command, [...launch.args], {
                cwd: launch.cwd,
                env: launch.env,
                serialization: "advanced",
                stdio: ["ignore", "ignore", "ignore", "ipc"],
              });
              child.once("error", reject);
              child.on("message", (msg: WorkerMain.SkillMutationWorkerMessage) => {
                if (msg.type === "ready") {
                  child.send({
                    type: "job",
                    id: 1,
                    job: {
                      op: "observe",
                      proof: {
                        ...fx.proof("direct-ipc-huge"),
                        extra: "z".repeat(WorkerMain.SKILL_WORKER_MAX_METADATA_BYTES + 1),
                      },
                    },
                  });
                } else if (msg.type === "result") {
                  child.once("exit", () => resolve(msg));
                  child.disconnect();
                }
              });
            }),
        );
        assert.strictEqual(childReply.type, "result");
        if (childReply.type === "result" && !childReply.ok) {
          assert.strictEqual(childReply.error.reason, "message-too-large");
        } else {
          assert.fail("expected message-too-large result");
        }
      }),
    ),
  );

  it.live(
    "publishes and observes deep-path 512-file 16-level 409-byte Copy, refuses oversized projected images pre-dispatch, and reports result-undeliverable after completion",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* makeFixture();
          const plan = deepPathCopyPlan();
          yield* Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            const published = yield* worker.publishCopy(fx.proof("deep-copy"), ABSENT, OP_1, plan);
            assert.strictEqual(published.descriptorDigest, plan.descriptorDigest);
            assert.strictEqual(
              published.entries.length,
              LIMITS.maxFiles * (LIMITS.maxDepth + 1) + 1,
            );
            const observed = yield* worker.observe(fx.proof("deep-copy"));
            assert.strictEqual(observed.kind, "tree-summary");
            if (observed.kind === "tree-summary") {
              assert.strictEqual(observed.descriptorDigest, plan.descriptorDigest);
              assert.strictEqual(observed.entryCount, published.entries.length);
            }
          }).pipe(Effect.provide(Layer.fresh(Worker.layer)));

          // A job whose projected SkillTreeImage exceeds SKILL_WORKER_MAX_REPLY_BYTES (while request metadata fits)
          // is refused pre-dispatch with message-too-large and zero spawns / dispatches.
          let preDispatchSpawns = 0;
          let preDispatchSends = 0;
          const deepSegments = Array.from(
            { length: 39 },
            (_, lvl) => `s${String(lvl).padStart(2, "0")}-${"z".repeat(85)}`,
          );
          const oversizedImageFiles = Array.from({ length: 150 }, (_, i) => ({
            path: [
              `r${String(i).padStart(3, "0")}-${"z".repeat(84)}`,
              ...deepSegments,
              "f.txt",
            ].join("/"),
            bytes: new Uint8Array([1]),
            executable: false,
          }));
          yield* Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            const refused = yield* Effect.flip(
              worker.publishCopy(fx.proof("image-too-big"), ABSENT, OP_2, {
                descriptorDigest: sha256Digest("x"),
                files: oversizedImageFiles,
              }),
            );
            assert.strictEqual(refused.reason, "message-too-large");
          }).pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              onEvent: (e) => {
                if (e.type === "spawn") preDispatchSpawns += 1;
                if (e.type === "dispatched") preDispatchSends += 1;
              },
            }),
          );
          assert.strictEqual(preDispatchSpawns, 0);
          assert.strictEqual(preDispatchSends, 0);

          // A completed Copy whose reply exceeds the child's delivery budget settles result-undeliverable, not message-too-large.
          const executable = yield* HostProcess.ExecutablePath;
          const workerMainUrl = NodeURL.pathToFileURL(
            NodeURL.fileURLToPath(new URL("./skillMutationWorkerMain.ts", import.meta.url)),
          ).href;
          const undeliverableEvents: Array<Worker.SkillMutationWorkerEvent> = [];
          yield* Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            const err = yield* Effect.flip(
              worker.publishCopy(fx.proof("undeliverable-copy"), ABSENT, OP_3, smallCopyPlan()),
            );
            assert.strictEqual(err.reason, "result-undeliverable");
            assert.notStrictEqual(err.reason, "message-too-large");
          }).pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              launch: () => ({
                command: executable,
                args: [
                  "--input-type=module",
                  "-e",
                  `import { runSkillMutationWorker } from ${JSON.stringify(workerMainUrl)}; await runSkillMutationWorker({ maxReplyBytes: 512 });`,
                ],
                cwd: "/",
                env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
              }),
              onEvent: (e) => undeliverableEvents.push(e),
            }),
          );
          assert.lengthOf(
            undeliverableEvents.filter((e) => e.type === "dispatched"),
            1,
          );
          assert.isTrue(
            NodeFS.existsSync(fx.path.join(fx.parent, "undeliverable-copy", "SKILL.md")),
          );

          // A correlated child-side message-too-large after IPC dispatch must be classified worker-lost and retire the child.
          const postDispatchTooLargeEvents: Array<Worker.SkillMutationWorkerEvent> = [];
          yield* Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            const err = yield* Effect.flip(
              worker.publishCopy(
                fx.proof("post-dispatch-too-large"),
                ABSENT,
                OP_4,
                smallCopyPlan(),
              ),
            );
            assert.strictEqual(err.reason, "worker-lost");
          }).pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              launch: () => ({
                command: executable,
                args: [
                  "--input-type=module",
                  "-e",
                  `import { runSkillMutationWorker } from ${JSON.stringify(workerMainUrl)}; const rawSend = process.send.bind(process); process.send = (m, ...rest) => rawSend(m && m.type === "result" && m.ok ? { type: "result", id: m.id, ok: false, error: { reason: "message-too-large" }, copyMaskProbes: m.copyMaskProbes } : m, ...rest); await runSkillMutationWorker();`,
                ],
                cwd: "/",
                env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
              }),
              onEvent: (e) => postDispatchTooLargeEvents.push(e),
            }),
          );
          assert.lengthOf(
            postDispatchTooLargeEvents.filter((e) => e.type === "dispatched"),
            1,
          );
          assert.lengthOf(
            postDispatchTooLargeEvents.filter((e) => e.type === "started"),
            1,
          );
          const postDispatchExits = postDispatchTooLargeEvents.filter((e) => e.type === "exit");
          assert.lengthOf(postDispatchExits, 1);
          assert.strictEqual(postDispatchExits[0]!.signal, "SIGKILL");
          assert.isTrue(
            NodeFS.existsSync(fx.path.join(fx.parent, "post-dispatch-too-large", "SKILL.md")),
          );
        }),
      ),
  );

  it.effect(
    "retires a timed-out child before launching a replacement, settles worker-lost with zero sends while exit is unconfirmed, and awaits retirement on scope close",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* makeFixture();
          const executable = yield* HostProcess.ExecutablePath;
          const script = (stall: boolean) =>
            stall
              ? `process.send({type:"ready",copyMaskProbes:1});process.on("message",(m)=>{process.send({type:"started",id:m.id});});`
              : `process.send({type:"ready",copyMaskProbes:1});process.on("message",(m)=>{process.send({type:"result",id:m.id,ok:true,value:{kind:"absent"},copyMaskProbes:1});});`;

          // Case 1: real SIGKILL retirement strictly precedes launch-2.
          const timeline: Array<string> = [];
          const started1 = yield* Deferred.make<void>();
          let launches = 0;
          yield* Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            const first = yield* Effect.forkChild(
              Effect.flip(worker.observe(fx.proof("timeout-retire-1"))),
              { startImmediately: true },
            );
            yield* Deferred.await(started1);
            yield* TestClock.adjust(Duration.millis(30_000));
            const err = yield* Fiber.join(first);
            assert.strictEqual(err.reason, "worker-lost");
            timeline.push("worker-lost");
            const second = yield* worker.observe(fx.proof("timeout-retire-2"));
            assert.deepStrictEqual(second, ABSENT);
          }).pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              launch: () => {
                launches += 1;
                timeline.push(`launch-${launches}`);
                return {
                  command: executable,
                  args: ["-e", script(launches === 1)],
                  cwd: "/",
                  env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
                };
              },
              onEvent: (e) => {
                if (e.type === "started" && e.id === 1) Deferred.doneUnsafe(started1, Exit.void);
                if (e.type === "exit") timeline.push(`exit-${e.pid}`);
              },
            }),
          );
          const exitIdx = timeline.findIndex((entry) => entry.startsWith("exit-"));
          const secondLaunchIdx = timeline.indexOf("launch-2");
          assert.isAbove(exitIdx, -1);
          assert.isAbove(secondLaunchIdx, exitIdx, `timeline: ${timeline.join(" -> ")}`);

          // Case 2: while exit remains unconfirmed, a subsequent dispatch settles worker-lost with zero sends,
          // and scope close waits for the retired child to exit.
          const unconfirmedStarted = yield* Deferred.make<void>();
          let heldChild: NodeChildProcess.ChildProcess | null = null;
          let unconfirmedLaunches = 0;
          const unconfirmedEvents: Array<Worker.SkillMutationWorkerEvent> = [];
          const scope = yield* Scope.make();
          const ctx = yield* Layer.buildWithScope(
            Layer.fresh(Worker.layer).pipe(
              Layer.provide(
                Layer.succeed(Worker.SkillMutationWorkerConfig, {
                  launch: () => {
                    unconfirmedLaunches += 1;
                    return {
                      command: executable,
                      args: ["-e", script(true)],
                      cwd: "/",
                      env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
                    };
                  },
                  killChild: (child) => {
                    heldChild = child;
                  },
                  onEvent: (e) => {
                    unconfirmedEvents.push(e);
                    if (e.type === "started" && e.id === 1)
                      Deferred.doneUnsafe(unconfirmedStarted, Exit.void);
                  },
                }),
              ),
            ),
            scope,
          );
          const worker = Context.get(ctx, Worker.SkillMutationWorker);
          yield* Effect.gen(function* () {
            const first = yield* Effect.forkChild(
              Effect.flip(worker.observe(fx.proof("unconfirmed-1"))),
              { startImmediately: true },
            );
            yield* Deferred.await(unconfirmedStarted);
            yield* TestClock.adjust(Duration.millis(30_000));
            assert.strictEqual((yield* Fiber.join(first)).reason, "worker-lost");
            assert.isNotNull(heldChild);

            const second = yield* Effect.forkChild(
              Effect.flip(worker.observe(fx.proof("unconfirmed-2"))),
              { startImmediately: true },
            );
            yield* TestClock.adjust(Duration.millis(30_000));
            assert.strictEqual((yield* Fiber.join(second)).reason, "worker-lost");
            assert.strictEqual(unconfirmedLaunches, 1);
            assert.lengthOf(
              unconfirmedEvents.filter((e) => e.type === "dispatched"),
              1,
            );

            // Scope close also waits for the retired child rather than returning immediately.
            const closeFiber = yield* Effect.forkChild(Scope.close(scope, Exit.void), {
              startImmediately: true,
            });
            assert.isUndefined(closeFiber.pollUnsafe());
            heldChild!.kill("SIGKILL");
            yield* Fiber.join(closeFiber);
            assert.lengthOf(
              unconfirmedEvents.filter((e) => e.type === "exit"),
              1,
            );
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (heldChild && heldChild.exitCode === null && heldChild.signalCode === null) {
                  heldChild.kill("SIGKILL");
                }
              }),
            ),
          );
        }),
      ),
  );

  it.live(
    "rejects unknown observation kinds, malformed nested errors, and incomplete proofs without native calls or uncaught errors",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* makeFixture();
          const executable = yield* HostProcess.ExecutablePath;
          const customChild = (script: string): Worker.SkillMutationWorkerLaunchSpec => ({
            command: executable,
            args: ["-e", script],
            cwd: "/",
            env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
          });

          // 1. Unknown observation kind must settle worker-lost, never succeed.
          yield* Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            const err = yield* Effect.flip(worker.observe(fx.proof("bad-obs-kind")));
            assert.strictEqual(err.reason, "worker-lost");
          }).pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              launch: () =>
                customChild(
                  `process.send({type:"ready",copyMaskProbes:1});process.on("message",(m)=>{process.send({type:"result",id:m.id,ok:true,value:{kind:"mystery",identity:{dev:1n,ino:2n}},copyMaskProbes:1});});`,
                ),
            }),
          );

          // 2. Malformed nested native and observation errors must settle worker-lost without throwing in parent.
          for (const badError of [
            `{reason:"io",native:{call:123,reason:"bogus"}}`,
            `{reason:"conflict",observation:{reason:"bogus"}}`,
            `{reason:"io",native:{call:"openat",reason:"io"},observation:{reason:"changed"}}`,
          ]) {
            yield* Effect.gen(function* () {
              const worker = yield* Worker.SkillMutationWorker;
              const err = yield* Effect.flip(worker.observe(fx.proof("bad-nested-err")));
              assert.strictEqual(err.reason, "worker-lost");
            }).pipe(
              Effect.provide(Layer.fresh(Worker.layer)),
              Effect.provideService(Worker.SkillMutationWorkerConfig, {
                launch: () =>
                  customChild(
                    `process.send({type:"ready",copyMaskProbes:1});process.on("message",(m)=>{process.send({type:"result",id:m.id,ok:false,error:${badError},copyMaskProbes:1});});`,
                  ),
              }),
            );
          }

          // 3. Proofs with missing boundary.identity or wrong parents.length must be refused with invalid-job and no started frame.
          const isExecutable = yield* HostProcess.IsExecutable;
          const launch = Worker.resolveSkillMutationWorkerLaunch({ executable, isExecutable });
          const badProofs = [
            (() => {
              const p = fx.proof("missing-id");
              return { ...p, boundary: { path: p.boundary.path } };
            })(),
            { ...fx.proof("empty-parents"), parents: [] },
          ];
          for (const badProof of badProofs) {
            const { sawStarted, reply } = yield* Effect.promise(
              () =>
                new Promise<{ sawStarted: boolean; reply: WorkerMain.SkillMutationWorkerMessage }>(
                  (resolve, reject) => {
                    let sawStarted = false;
                    const child = NodeChildProcess.spawn(launch.command, [...launch.args], {
                      cwd: launch.cwd,
                      env: launch.env,
                      serialization: "advanced",
                      stdio: ["ignore", "ignore", "ignore", "ipc"],
                    });
                    child.once("error", reject);
                    child.on("message", (msg: WorkerMain.SkillMutationWorkerMessage) => {
                      if (msg.type === "ready") {
                        child.send({
                          type: "job",
                          id: 1,
                          job: { op: "observe", proof: badProof },
                        });
                      } else if (msg.type === "started") {
                        sawStarted = true;
                      } else if (msg.type === "result") {
                        child.once("exit", () => resolve({ sawStarted, reply: msg }));
                        child.disconnect();
                      }
                    });
                  },
                ),
            );
            assert.isFalse(sawStarted);
            assert.strictEqual(reply.type, "result");
            if (reply.type === "result" && !reply.ok) {
              assert.strictEqual(reply.error.reason, "invalid-job");
            } else {
              assert.fail("expected invalid-job result");
            }
          }

          // 4. Parent preflight rejects wrong parents.length before spawning any child.
          let badParentSpawns = 0;
          yield* Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            const err = yield* Effect.flip(
              worker.observe({ ...fx.proof("empty-parents"), parents: [] }),
            );
            assert.strictEqual(err.reason, "invalid-job");
          }).pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              onEvent: (e) => {
                if (e.type === "spawn") badParentSpawns += 1;
              },
            }),
          );
          assert.strictEqual(badParentSpawns, 0);
        }),
      ),
  );

  it.live(
    "runs Setup creation, observation, and reversal methods in one reused child with umask 027",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const temp = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "t3-skill-worker-setup-" }),
          );
          const root = path.join(temp, "checkout");
          const agents = path.join(root, ".agents");
          const skills = path.join(agents, "skills");
          const claude = path.join(root, ".claude");
          const aliasPath = path.join(claude, "skills");
          NodeFS.mkdirSync(root, { recursive: true });
          const dir = (pathname: string) => {
            const stat = NodeFS.lstatSync(pathname, { bigint: true });
            return { path: pathname, identity: { dev: stat.dev, ino: stat.ino } };
          };
          const setupProof = (): ProvedSetupParents => ({
            boundary: dir(root),
            parents: [
              NodeFS.existsSync(agents) ? dir(agents) : null,
              NodeFS.existsSync(skills) ? dir(skills) : null,
            ],
            targetIdentity: SkillOperationTargetIdentity.make("setup-worker-target"),
          });

          const executable = yield* HostProcess.ExecutablePath;
          const isExecutable = yield* HostProcess.IsExecutable;
          const baseLaunch = Worker.resolveSkillMutationWorkerLaunch({ executable, isExecutable });
          const events: Array<Worker.SkillMutationWorkerEvent> = [];

          yield* Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            const first = yield* worker.createSetupParent(setupProof(), [null, null]);
            assert.isNotNull(first[0]);
            assert.isNull(first[1]);
            assert.strictEqual(NodeFS.lstatSync(agents).mode & 0o777, 0o750);

            const second = yield* worker.createSetupParent(setupProof(), first);
            assert.isNotNull(second[1]);
            assert.strictEqual(NodeFS.lstatSync(skills).mode & 0o777, 0o750);

            const claudeId = yield* worker.createSetupClaudeParent(setupProof(), second);
            assert.strictEqual(NodeFS.lstatSync(claude).mode & 0o777, 0o750);

            const alias = yield* worker.createSetupClaudeAlias(setupProof(), second, claudeId);
            assert.strictEqual(alias.kind, "link");
            assert.strictEqual(alias.target, "../.agents/skills");
            assert.strictEqual(NodeFS.readlinkSync(aliasPath), "../.agents/skills");

            const observed = yield* worker.observeSetup(setupProof(), { includeClaude: true });
            assert.strictEqual(observed.agents.kind, "directory");
            assert.strictEqual(observed.agentsSkills.kind, "directory");
            assert.strictEqual(observed.claude.kind, "directory");
            assert.strictEqual(observed.claudeSkills.kind, "link");

            const sentinel = path.join(skills, "keep.txt");
            NodeFS.writeFileSync(sentinel, "preserve");
            const usedErr = yield* Effect.flip(
              worker.removeSetupDirectory(setupProof(), "agents-skills", second[1]!),
            );
            assert.strictEqual(usedErr.reason, "conflict");
            assert.strictEqual(NodeFS.readFileSync(sentinel, "utf8"), "preserve");
            NodeFS.unlinkSync(sentinel);

            assert.deepStrictEqual(
              yield* worker.removeSetupClaudeAlias(setupProof(), claudeId, alias),
              ABSENT,
            );
            assert.deepStrictEqual(
              yield* worker.removeSetupDirectory(setupProof(), "claude", claudeId),
              ABSENT,
            );
            assert.deepStrictEqual(
              yield* worker.removeSetupDirectory(setupProof(), "agents-skills", second[1]!),
              ABSENT,
            );
            assert.deepStrictEqual(
              yield* worker.removeSetupDirectory(setupProof(), "agents", first[0]!),
              ABSENT,
            );

            const afterRemoval = yield* worker.observeSetup(setupProof(), { includeClaude: true });
            assert.deepStrictEqual(afterRemoval.agents, ABSENT);
            assert.deepStrictEqual(afterRemoval.agentsSkills, ABSENT);
            assert.deepStrictEqual(afterRemoval.claude, ABSENT);
            assert.deepStrictEqual(afterRemoval.claudeSkills, ABSENT);
          }).pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              launch: () => ({
                command: "/bin/sh",
                args: [
                  "-c",
                  'umask 027 && exec "$@"',
                  "sh",
                  baseLaunch.command,
                  ...baseLaunch.args,
                ],
                cwd: baseLaunch.cwd,
                env: baseLaunch.env,
              }),
              onEvent: (event) => events.push(event),
            }),
          );

          const spawns = events.filter((event) => event.type === "spawn");
          const settled = events.filter((event) => event.type === "settled");
          assert.lengthOf(spawns, 1);
          assert.strictEqual(spawns[0]!.copyMaskProbes, 1);
          assert.isTrue(settled.length >= 10);
          for (const event of settled) {
            assert.strictEqual(event.copyMaskProbes, 1);
          }
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.live.each(["worker-lost", "result-undeliverable"] as const)(
    "observes both Park locations and parents after %s without replaying the move",
    (cut) =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* makeFixture();
          const { parent, off } = parkProofs(fx);
          const file = fx.path.join(fx.parent, "demo-skill/SKILL.md");
          NodeFS.mkdirSync(fx.path.dirname(file));
          NodeFS.writeFileSync(file, "parked in a real worker");
          const executable = yield* HostProcess.ExecutablePath;
          const events: Array<Worker.SkillMutationWorkerEvent> = [];
          const moduleUrl = new URL("./skillMutationWorkerMain.ts", import.meta.url).href;
          let launches = 0;
          const cutReply = `
          const send = process.send.bind(process);
          process.send = (message, ...args) => {
            if (message.id === 3 && message.type === "result" && message.ok) {
              ${cut === "worker-lost" ? "process.exit(0);" : 'return send({ ...message, ok: false, error: { reason: "result-undeliverable" } }, ...args);'}
            }
            return send(message, ...args);
          };
        `;
          yield* Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            const created = yield* worker.createParkParent(parent, [
              parent.parkedParents[0]!.identity,
              null,
            ]);
            const { endpoints } = parkProofs(fx);
            const before = yield* worker.observeParkEndpoints(endpoints);
            assert.strictEqual(before.original.kind, "tree-summary");
            assert.deepStrictEqual(before.parked, ABSENT);
            if (before.original.kind !== "tree-summary")
              throw new Error("Expected the original tree");
            const move: ParkTreeMove = {
              ...endpoints,
              direction: "park",
              observedAt: "c".repeat(64),
              sourceIdentity: before.original.identity,
              sourceDefinition: { name: "SKILL.md", identity: dirLocator(file).identity },
            };
            const failed = yield* Effect.flip(worker.moveParkTree(move, before.original));
            assert.strictEqual(failed.reason, cut);
            assert.deepStrictEqual(yield* worker.observeParkParent(parent), created);
            const after = yield* worker.observeParkEndpoints(endpoints);
            assert.deepStrictEqual(after, { original: ABSENT, parked: before.original });
            assert.strictEqual(
              NodeFS.readFileSync(fx.path.join(off, move.leaf, "SKILL.md"), "utf8"),
              "parked in a real worker",
            );
            assert.lengthOf(
              events.filter((event) => event.type === "dispatched"),
              5,
            );
            const spawns = events.filter((event) => event.type === "spawn");
            assert.lengthOf(spawns, cut === "worker-lost" ? 2 : 1);
            if (cut === "worker-lost") {
              const exited = events.findIndex(
                (event) => event.type === "exit" && event.pid === spawns[0]!.pid,
              );
              assert.isAtLeast(exited, 0);
              assert.isBelow(exited, events.indexOf(spawns[1]!));
            }
          }).pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              launch: () => ({
                command: executable,
                cwd: "/",
                env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
                args: [
                  "--input-type=module",
                  "-e",
                  `${++launches === 1 ? cutReply : ""}
              const { runSkillMutationWorker } = await import(${JSON.stringify(moduleUrl)});
              await runSkillMutationWorker();`,
                ],
              }),
              onEvent: (event) => events.push(event),
            }),
          );
        }),
      ),
  );

  it.live("refuses an undeliverable Park result before mkdir or rename", () =>
    withNode(
      Effect.gen(function* () {
        if (!(yield* isPosixHost)) return;
        const readParkIdentity = yield* parkIdentityReader;
        const fx = yield* makeFixture();
        const { off, parent } = parkProofs(fx);
        const executable = yield* HostProcess.ExecutablePath;
        const url = new URL("./skillMutationWorkerMain.ts", import.meta.url).href;
        yield* Effect.gen(function* () {
          const worker = yield* Worker.SkillMutationWorker;
          const failure = yield* Effect.flip(
            worker.createParkParent(parent, [parent.parkedParents[0]!.identity, null]),
          );
          assert.strictEqual(failure.reason, "result-undeliverable");
          assert.isFalse(NodeFS.existsSync(off));
          NodeFS.mkdirSync(off);
          const { endpoints } = parkProofs(fx);
          const folder = fx.path.join(fx.parent, endpoints.leaf);
          NodeFS.mkdirSync(folder);
          const file = fx.path.join(folder, "SKILL.md");
          NodeFS.writeFileSync(file, "expected");
          const image = yield* (yield* Tree.SkillMutationTree).observe(fx.proof());
          if (image.kind !== "tree") throw new Error("Expected the original tree");
          const move: ParkTreeMove = {
            ...endpoints,
            direction: "park",
            observedAt: "c".repeat(64),
            sourceIdentity: image.identity,
            sourceDefinition: { name: "SKILL.md", identity: dirLocator(file).identity },
          };
          assert.strictEqual(
            (yield* Effect.flip(worker.moveParkTree(move, image))).reason,
            "result-undeliverable",
          );
          assert.deepStrictEqual(readParkIdentity(folder), image.identity);
          assert.deepStrictEqual(NodeFS.readdirSync(off), []);
        }).pipe(
          Effect.provide(Layer.merge(Worker.layer, Tree.layer)),
          Effect.provideService(Worker.SkillMutationWorkerConfig, {
            launch: () => ({
              command: executable,
              cwd: "/",
              env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
              args: [
                "--input-type=module",
                "-e",
                `const { runSkillMutationWorker } = await import(${JSON.stringify(url)}); await runSkillMutationWorker({ maxReplyBytes: 32 });`,
              ],
            }),
          }),
        );
      }),
    ),
  );

  it.live.each([
    { step: ".agents", bytes: 129 },
    { step: "skills-off", bytes: 226 },
    { step: "rename", bytes: 605 },
  ])("preflights the full birth-time reply before $step", ({ step, bytes }) =>
    withNode(
      Effect.gen(function* () {
        if (!(yield* isPosixHost)) return;
        const readParkIdentity = yield* parkIdentityReader;
        const fx = yield* makeFixture();
        const { off, parent } = parkProofs(fx);
        const executable = yield* HostProcess.ExecutablePath;
        const url = new URL("./skillMutationWorkerMain.ts", import.meta.url).href;
        const agents = fx.path.dirname(off);
        const folder = fx.path.join(fx.parent, "demo-skill");
        let moveJob: { move: ParkTreeMove; expected: Tree.TreePreimage } | undefined;
        if (step === "rename") {
          NodeFS.mkdirSync(off);
          NodeFS.mkdirSync(folder);
          const file = fx.path.join(folder, "SKILL.md");
          NodeFS.writeFileSync(file, "skill");
          const expected = yield* Effect.flatMap(Tree.SkillMutationTree, (tree) =>
            tree.observe(fx.proof()),
          ).pipe(Effect.provide(Tree.layer));
          if (expected.kind !== "tree") assert.fail("Expected the original tree");
          moveJob = {
            expected,
            move: {
              ...parkProofs(fx).endpoints,
              direction: "park",
              observedAt: "c".repeat(64),
              sourceIdentity: readParkIdentity(folder),
              sourceDefinition: { name: "SKILL.md", identity: readParkIdentity(file) },
            },
          };
        }
        if (step === ".agents") NodeFS.renameSync(agents, agents + "-saved");
        const operation = Effect.gen(function* () {
          const worker = yield* Worker.SkillMutationWorker;
          if (moveJob !== undefined)
            return yield* worker.moveParkTree(moveJob.move, moveJob.expected);
          if (step === ".agents")
            return yield* worker.createParkParent({ ...parent, parkedParents: [null, null] }, [
              null,
              null,
            ]);
          return yield* worker.createParkParent(parent, [
            withoutParkBirthTime(readParkIdentity(agents)),
            null,
          ]);
        });
        const withBudget = (maxReplyBytes: number) =>
          operation.pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              launch: () => ({
                command: executable,
                cwd: "/",
                env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
                args: [
                  "--input-type=module",
                  "-e",
                  `const { runSkillMutationWorker } = await import(${JSON.stringify(url)}); await runSkillMutationWorker({ maxReplyBytes: ${maxReplyBytes} });`,
                ],
              }),
            }),
          );
        const target =
          step === ".agents"
            ? agents
            : step === "skills-off"
              ? off
              : fx.path.join(off, "demo-skill");
        const failed = yield* Effect.flip(withBudget(bytes - 1));
        assert.strictEqual(failed.reason, "result-undeliverable");
        assert.isFalse(NodeFS.existsSync(target));
        const result = yield* withBudget(bytes);
        if ("kind" in result) {
          assert.deepStrictEqual(result.identity, readParkIdentity(target));
          assert.isFalse(NodeFS.existsSync(folder));
        } else {
          assert.deepStrictEqual(result, [
            readParkIdentity(agents),
            step === ".agents" ? null : readParkIdentity(off),
          ]);
        }
      }),
    ),
  );

  it.effect("bounds both Park chains and keeps the off root outside ordinary worker jobs", () =>
    withNode(
      Effect.gen(function* () {
        const fx = yield* makeFixture();
        const { endpoints, parent } = parkProofs(fx);
        for (const proof of [
          { ...endpoints, originalParents: [null, endpoints.originalParents[1]] },
          { ...endpoints, originalRoot: ".opencode/skills" },
          { ...endpoints, scope: "worktree" },
          { ...endpoints, parkedRoot: ".claude/skills" },
          { ...endpoints, leaf: ".T3-skill-swap-local" },
          { ...endpoints, parkedParents: [null, endpoints.originalParents[1]] },
        ]) {
          assert.deepStrictEqual(
            WorkerMain.decodeWorkerJob({ op: "observeParkEndpoints", proof }),
            { ok: false, reason: "invalid-job" },
          );
        }
        for (const field of ["originalParents", "parkedParents"] as const) {
          const proof = {
            ...endpoints,
            [field]: [{ path: "/" + "x".repeat(4096), identity: parent.boundary.identity }, null],
          };
          assert.deepStrictEqual(
            WorkerMain.decodeWorkerJob({ op: "observeParkEndpoints", proof }),
            { ok: false, reason: "message-too-large" },
          );
        }
        assert.deepStrictEqual(
          WorkerMain.decodeWorkerJob({
            op: "observe",
            proof: { ...fx.proof(), rootKind: parent.parkedRoot },
          }),
          { ok: false, reason: "invalid-job" },
        );
      }),
    ),
  );

  it.live("rejects malformed Setup worker jobs before spawn and propagates child mask errors", () =>
    Effect.scoped(
      Effect.gen(function* () {
        if (!(yield* isPosixHost)) return;
        const fx = yield* makeFixture();
        const oversizedProof: ProvedSetupParents = {
          boundary: { path: `/${"a".repeat(4_100)}`, identity: { dev: 1n, ino: 2n } },
          parents: [null, null],
          targetIdentity: SkillOperationTargetIdentity.make("setup-oversized"),
        };

        let spawns = 0;
        yield* Effect.gen(function* () {
          const worker = yield* Worker.SkillMutationWorker;
          const tooLarge = yield* Effect.flip(
            worker.createSetupParent(oversizedProof, [null, null]),
          );
          assert.strictEqual(tooLarge.reason, "message-too-large");
          const invalidTarget = yield* Effect.flip(
            worker.dispatch({
              op: "removeSetupDirectory",
              proof: fx.setupProof(),
              target: "invalid" as "agents",
              expected: { dev: 1n, ino: 2n },
            }),
          );
          assert.strictEqual(invalidTarget.reason, "invalid-job");
        }).pipe(
          Effect.provide(Layer.fresh(Worker.layer)),
          Effect.provideService(Worker.SkillMutationWorkerConfig, {
            onEvent: (event) => {
              if (event.type === "spawn") spawns += 1;
            },
          }),
        );
        assert.strictEqual(spawns, 0);

        // When the child's umask probe fails at startup, Setup directory creation fails with io.
        const executable = yield* HostProcess.ExecutablePath;
        const isExecutable = yield* HostProcess.IsExecutable;
        const baseLaunch = Worker.resolveSkillMutationWorkerLaunch({ executable, isExecutable });
        const workerMainUrl = NodeURL.pathToFileURL(
          fx.path.resolve(NodeURL.fileURLToPath(import.meta.url), "../skillMutationWorkerMain.ts"),
        ).href;
        yield* Effect.gen(function* () {
          const worker = yield* Worker.SkillMutationWorker;
          const neutralErr = yield* Effect.flip(
            worker.createSetupParent({ ...fx.setupProof(), parents: [null, null] }, [null, null]),
          );
          assert.strictEqual(neutralErr.reason, "io");
          const park = parkProofs(fx);
          assert.strictEqual(
            (yield* Effect.flip(
              worker.createParkParent(park.parent, [park.parent.parkedParents[0]!.identity, null]),
            )).reason,
            "io",
          );
          assert.isFalse(NodeFS.existsSync(park.off));
          const fullSetup = fx.setupProof();
          const claudeErr = yield* Effect.flip(
            worker.createSetupClaudeParent(fullSetup, [
              fullSetup.parents[0]!.identity,
              fullSetup.parents[1]!.identity,
            ]),
          );
          assert.strictEqual(claudeErr.reason, "io");
        }).pipe(
          Effect.provide(Layer.fresh(Worker.layer)),
          Effect.provideService(Worker.SkillMutationWorkerConfig, {
            launch: () => ({
              command: baseLaunch.command,
              args: [
                "--input-type=module",
                "-e",
                `const { runSkillMutationWorker } = await import(${JSON.stringify(workerMainUrl)}); await runSkillMutationWorker({ readCopyMask: () => { throw new Error("umask failed"); } });`,
              ],
              cwd: baseLaunch.cwd,
              env: baseLaunch.env,
            }),
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  it.live(
    "prepares and publishes max 512-file / 32 MiB Copy from Library CAS descriptors off-loop and rejects tampered, missing, or symlinked blobs (R-73)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* makeFixture();
          const blobsDir = fx.path.join(fx.root, "..", "cas-blobs");
          NodeFS.mkdirSync(blobsDir, { recursive: true });
          const writeBlob = (bytes: Uint8Array) => {
            const digest = sha256Digest(bytes);
            const hex = digest.slice("sha256:".length);
            const shard = fx.path.join(blobsDir, hex.slice(0, 2));
            NodeFS.mkdirSync(shard, { recursive: true });
            const target = fx.path.join(shard, hex);
            if (!NodeFS.existsSync(target)) {
              NodeFS.writeFileSync(target, bytes);
            }
            return { digest, target };
          };

          const events: Array<Worker.SkillMutationWorkerEvent> = [];
          const payloadSize = 64 * 1024;
          const skillMdBytes = Buffer.from(
            `---\nname: max-copy\ndescription: "Ünicode 🚀 max Copy"\n---\n# Max Copy\n`,
            "utf8",
          );
          const skillBlob = writeBlob(skillMdBytes);
          const descriptors: Array<{
            readonly path: string;
            readonly sha256: ReturnType<typeof sha256Digest>;
            readonly size: number;
            readonly executable: boolean;
          }> = [
            {
              path: "SKILL.md",
              sha256: skillBlob.digest,
              size: skillMdBytes.byteLength,
              executable: false,
            },
          ];
          for (let index = 0; index < LIMITS.maxFiles - 1; index += 1) {
            const bytes = Buffer.alloc(payloadSize - (index === 0 ? 4096 : 0), (index % 251) + 1);
            const blob = writeBlob(bytes);
            descriptors.push({
              path: `data/file-${String(index).padStart(3, "0")}.bin`,
              sha256: blob.digest,
              size: bytes.byteLength,
              executable: index % 17 === 0,
            });
          }

          const workerScope = yield* Scope.make();
          const workerContext = yield* Layer.buildWithScope(
            Layer.fresh(Worker.layer).pipe(
              Layer.provide(
                Layer.succeed(Worker.SkillMutationWorkerConfig, {
                  onEvent: (event) => {
                    events.push(event);
                  },
                }),
              ),
            ),
            workerScope,
          );
          const worker = Context.get(workerContext, Worker.SkillMutationWorker);
          const source: WorkerMain.CopyLibrarySource = {
            blobsDir,
            packageId: "ws-max" as never,
            revisionId: `sha256:${"a".repeat(64)}` as never,
            componentId: "max-copy" as never,
            files: descriptors,
          };

          yield* Effect.gen(function* () {
            const prepared = yield* worker.prepareCopy(source);
            assert.strictEqual(prepared.ok, true);
            if (!prepared.ok) return;
            assert.strictEqual(prepared.provenanceKind, "frontmatter");
            assert.match(prepared.portableDigest ?? "", /^[0-9a-f]{64}$/u);
            assert.strictEqual(prepared.fileCount, LIMITS.maxFiles);
            assert.isFalse("skillMdBytes" in prepared);

            const published = yield* worker.publishCopy(fx.proof("desc-copy"), ABSENT, OP_1, {
              kind: "library",
              descriptorDigest: prepared.descriptorDigest,
              source,
            });
            assert.strictEqual(published.descriptorDigest, prepared.descriptorDigest);
            assert.strictEqual(
              published.entries.filter((entry) => entry.kind === "file").length,
              LIMITS.maxFiles,
            );

            // Tampered blob -> revision-corrupt on prepareCopy and conflict on publishCopy.
            const tamperedBytes = Buffer.from("tampered-skill", "utf8");
            NodeFS.writeFileSync(skillBlob.target, tamperedBytes);
            const tamperedPrepare = yield* worker.prepareCopy(source);
            assert.strictEqual(tamperedPrepare.ok, false);
            if (!tamperedPrepare.ok) {
              assert.strictEqual(tamperedPrepare.reason, "revision-corrupt");
            }
            const tamperedPublish = yield* Effect.flip(
              worker.publishCopy(fx.proof("tampered-copy"), ABSENT, OP_2, {
                kind: "library",
                descriptorDigest: prepared.descriptorDigest,
                source,
              }),
            );
            assert.strictEqual(tamperedPublish.reason, "conflict");

            // Symlinked blob -> revision-corrupt (O_NOFOLLOW).
            const outsideFile = fx.path.join(fx.root, "..", "outside-blob");
            NodeFS.writeFileSync(outsideFile, skillMdBytes);
            NodeFS.unlinkSync(skillBlob.target);
            NodeFS.symlinkSync(outsideFile, skillBlob.target);
            const symlinkPrepare = yield* worker.prepareCopy(source);
            assert.strictEqual(symlinkPrepare.ok, false);
            if (!symlinkPrepare.ok) {
              assert.strictEqual(symlinkPrepare.reason, "revision-corrupt");
            }

            // Missing blob -> revision-corrupt.
            NodeFS.unlinkSync(skillBlob.target);
            const missingPrepare = yield* worker.prepareCopy(source);
            assert.strictEqual(missingPrepare.ok, false);
            if (!missingPrepare.ok) {
              assert.strictEqual(missingPrepare.reason, "revision-corrupt");
            }
          }).pipe(Effect.ensuring(Scope.close(workerScope, Exit.void)));
        }),
      ),
  );

  it.live(
    "captureTree and publishArchive round-trip an exact 16 MiB archive off-loop with zero archive bytes over IPC",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* makeFixture();
          const controlFx = yield* makeFixture();
          const archiveDir = fx.path.join(fx.root, "..", "worker-archives");
          NodeFS.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
          const archiveDirLoc = dirLocator(archiveDir);

          // Build a rich tree with empty dir and custom modes, plus an exact 16 MiB tree.
          const richDir = fx.path.join(fx.parent, "rich-source");
          NodeFS.mkdirSync(richDir, { mode: 0o755 });
          NodeFS.writeFileSync(fx.path.join(richDir, "SKILL.md"), "# Rich\n");
          NodeFS.chmodSync(fx.path.join(richDir, "SKILL.md"), 0o640);
          NodeFS.mkdirSync(fx.path.join(richDir, "bin"), { mode: 0o755 });
          NodeFS.writeFileSync(fx.path.join(richDir, "bin", "run.sh"), "#!/bin/sh\necho ok\n");
          NodeFS.chmodSync(fx.path.join(richDir, "bin", "run.sh"), 0o755);
          NodeFS.mkdirSync(fx.path.join(richDir, "empty"), { mode: 0o700 });
          NodeFS.chmodSync(fx.path.join(richDir, "empty"), 0o700);
          NodeFS.chmodSync(richDir, 0o750);

          const buildMax16mTree = (baseParent: string, leafName: string) => {
            const dir = fx.path.join(baseParent, leafName);
            NodeFS.mkdirSync(dir);
            const overhead =
              SKILL_TREE_ARCHIVE_HEADER_BYTES +
              skillTreeArchiveRecordByteLength(0, 0) +
              skillTreeArchiveRecordByteLength(5, 0) +
              skillTreeArchiveRecordByteLength(5, 0);
            const firstBytes = Buffer.alloc(SKILL_TREE_ARCHIVE_MAX_FILE_BYTES, 0x31);
            const secondBytes = Buffer.alloc(
              SKILL_TREE_ARCHIVE_MAX_BYTES - overhead - SKILL_TREE_ARCHIVE_MAX_FILE_BYTES,
              0x32,
            );
            NodeFS.writeFileSync(fx.path.join(dir, "a.bin"), firstBytes);
            NodeFS.writeFileSync(fx.path.join(dir, "b.bin"), secondBytes);
          };
          buildMax16mTree(fx.parent, "max-16m-source");
          buildMax16mTree(controlFx.parent, "max-16m-control");

          const events: Array<Worker.SkillMutationWorkerEvent> = [];
          let activeLoopTurns = 0;
          let activeJobId: number | null = null;
          let loopHandle: ReturnType<typeof setImmediate> | null = null;
          const stopLoop = () => {
            if (loopHandle !== null) {
              clearImmediate(loopHandle);
              loopHandle = null;
            }
          };
          const startLoop = () => {
            activeLoopTurns = 0;
            const pump = () => {
              activeLoopTurns += 1;
              loopHandle = setImmediate(pump);
            };
            loopHandle = setImmediate(pump);
          };

          const workerScope = yield* Scope.make();
          const workerContext = yield* Layer.buildWithScope(
            Layer.fresh(Worker.layer).pipe(
              Layer.provide(
                Layer.succeed(Worker.SkillMutationWorkerConfig, {
                  onEvent: (event) => {
                    events.push(event);
                    if (event.type === "started" && event.id === activeJobId) {
                      startLoop();
                    } else if (event.type === "settled" && event.id === activeJobId) {
                      stopLoop();
                    }
                  },
                }),
              ),
            ),
            workerScope,
          );
          const worker = Context.get(workerContext, Worker.SkillMutationWorker);

          yield* Effect.gen(function* () {
            // 1. Rich tree round trip through private archive file.
            const richCaptured = yield* worker.captureTree(fx.proof("rich-source"), {
              directory: archiveDirLoc,
              fileName: "rich.t3sa",
            });
            assert.strictEqual(richCaptured.kind, "captured");
            if (richCaptured.kind !== "captured") return;
            assert.strictEqual(richCaptured.archive.version, SKILL_TREE_ARCHIVE_VERSION);
            assert.isFalse("bytes" in richCaptured.archive);
            const archiveFile = fx.path.join(archiveDir, "rich.t3sa");
            const fileStat = NodeFS.lstatSync(archiveFile);
            assert.strictEqual(fileStat.mode & 0o777, 0o600);
            assert.strictEqual(fileStat.size, richCaptured.archive.byteLength);

            const richPublished = yield* worker.publishArchive(
              fx.proof("rich-restored"),
              ABSENT,
              OP_1,
              {
                directory: archiveDirLoc,
                fileName: "rich.t3sa",
                sha256: richCaptured.archive.sha256,
                byteLength: richCaptured.archive.byteLength,
              },
            );
            assert.strictEqual(richCaptured.image.kind, "tree-summary");
            assert.isFalse("entries" in richCaptured.image);
            assert.strictEqual(richPublished.kind, "tree-summary");
            assert.isFalse("entries" in richPublished);
            assert.strictEqual(richPublished.descriptorDigest, richCaptured.image.descriptorDigest);
            assert.strictEqual(richPublished.rawFingerprint, richCaptured.image.rawFingerprint);
            assert.strictEqual(richPublished.entryCount, richCaptured.image.entryCount);
            assert.strictEqual(richPublished.fileCount, richCaptured.image.fileCount);
            assert.strictEqual(richPublished.directoryCount, richCaptured.image.directoryCount);
            assert.strictEqual(richPublished.totalBytes, richCaptured.image.totalBytes);

            // Re-capture produces an identical digest.
            const richRecaptured = yield* worker.captureTree(fx.proof("rich-restored"), {
              directory: archiveDirLoc,
              fileName: "rich-again.t3sa",
            });
            assert.strictEqual(richRecaptured.kind, "captured");
            if (richRecaptured.kind === "captured") {
              assert.strictEqual(richRecaptured.archive.sha256, richCaptured.archive.sha256);
              assert.deepStrictEqual(richRecaptured.image, richPublished);
            }

            // 2. Exact 16 MiB capture off-loop: main event loop makes progress while worker runs.
            activeJobId = 4;
            const maxCaptured = yield* worker
              .captureTree(fx.proof("max-16m-source"), {
                directory: archiveDirLoc,
                fileName: "max-16m.t3sa",
              })
              .pipe(Effect.ensuring(Effect.sync(stopLoop)));
            const captureTurns = activeLoopTurns;
            assert.strictEqual(maxCaptured.kind, "captured");
            if (maxCaptured.kind !== "captured") return;
            assert.strictEqual(maxCaptured.archive.byteLength, SKILL_TREE_ARCHIVE_MAX_BYTES);
            assert.strictEqual(maxCaptured.image.kind, "tree-summary");
            assert.isFalse("entries" in maxCaptured.image);
            assert.strictEqual(maxCaptured.image.entryCount, 3);
            assert.strictEqual(maxCaptured.image.fileCount, 2);
            assert.strictEqual(maxCaptured.image.directoryCount, 1);
            assert.isAbove(captureTurns, 0);

            // 3. Exact 16 MiB publishArchive off-loop: main event loop makes progress while worker runs.
            activeJobId = 5;
            const maxPublished = yield* worker
              .publishArchive(fx.proof("max-16m-restored"), ABSENT, OP_2, {
                directory: archiveDirLoc,
                fileName: "max-16m.t3sa",
                sha256: maxCaptured.archive.sha256,
                byteLength: maxCaptured.archive.byteLength,
              })
              .pipe(Effect.ensuring(Effect.sync(stopLoop)));
            const publishTurns = activeLoopTurns;
            assert.strictEqual(maxPublished.kind, "tree-summary");
            assert.isFalse("entries" in maxPublished);
            assert.strictEqual(maxPublished.descriptorDigest, maxCaptured.image.descriptorDigest);
            assert.strictEqual(maxPublished.rawFingerprint, maxCaptured.image.rawFingerprint);
            assert.strictEqual(maxPublished.totalBytes, maxCaptured.image.totalBytes);
            assert.isAbove(publishTurns, 0);

            // Entry-level check via read-only observeEntries (changes nothing) confirms every mode, size, and digest round-tripped.
            const sourceObserved = yield* worker.observeEntries(fx.proof("rich-source"));
            const restoredObserved = yield* worker.observeEntries(fx.proof("rich-restored"));
            assert.strictEqual(sourceObserved.kind, "tree");
            assert.strictEqual(restoredObserved.kind, "tree");
            if (sourceObserved.kind === "tree" && restoredObserved.kind === "tree") {
              assert.deepStrictEqual(
                restoredObserved.entries.map((entry) => [
                  entry.path,
                  entry.kind,
                  entry.mode & 0o777,
                  entry.size,
                  entry.sha256,
                ]),
                sourceObserved.entries.map((entry) => [
                  entry.path,
                  entry.kind,
                  entry.mode & 0o777,
                  entry.size,
                  entry.sha256,
                ]),
              );
            }

            // In-parent control: direct SkillMutationTree capture + publish runs synchronously (0 loop turns).
            let controlTurns = 0;
            let controlHandle: ReturnType<typeof setImmediate> | null = null;
            const controlResult = yield* Effect.flatMap(Tree.SkillMutationTree, (tree) =>
              Effect.gen(function* () {
                const cap = yield* tree.captureTree(controlFx.proof("max-16m-control"));
                if (cap.kind !== "captured") return null;
                return yield* tree.publishArchive(
                  controlFx.proof("max-16m-control-out"),
                  ABSENT,
                  OP_2,
                  cap.archive.bytes,
                );
              }),
            ).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (controlHandle !== null) {
                    clearImmediate(controlHandle);
                    controlHandle = null;
                  }
                }),
              ),
              Effect.provide(Tree.layer),
              Effect.provideService(
                Tree.BeforeSkillTreeAction,
                Effect.sync(() => {
                  if (controlHandle === null) {
                    controlHandle = setImmediate(() => {
                      controlTurns += 1;
                    });
                  }
                }),
              ),
            );
            assert.isNotNull(controlResult);
            assert.strictEqual(controlTurns, 0);

            // Still one reused child process across all 7 jobs.
            assert.lengthOf(
              events.filter((event) => event.type === "spawn"),
              1,
            );
          }).pipe(Effect.ensuring(Scope.close(workerScope, Exit.void)));
        }),
      ),
  );

  it.live(
    "captureTree and publishArchive enforce bounds pre-dispatch and in the child, and refuse tampered, symlinked, or malformed archive files without staging",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const fx = yield* makeFixture();
          const archiveDir = fx.path.join(fx.root, "..", "refusal-archives");
          NodeFS.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
          const archiveDirLoc = dirLocator(archiveDir);

          // 1. Parent pre-dispatch bounds refuse before spawning any child.
          let preSpawns = 0;
          yield* Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            const overCapPublish = yield* Effect.flip(
              worker.publishArchive(fx.proof("over-cap"), ABSENT, OP_1, {
                directory: archiveDirLoc,
                fileName: "big.t3sa",
                sha256: sha256Digest("x"),
                byteLength: SKILL_TREE_ARCHIVE_MAX_BYTES + 1,
              }),
            );
            assert.deepStrictEqual(
              { reason: overCapPublish.reason, unsent: overCapPublish.unsent },
              { reason: "message-too-large", unsent: true },
            );

            const overCapCapture = yield* Effect.flip(
              worker.captureTree(
                fx.proof("over-cap-capture"),
                { directory: archiveDirLoc, fileName: "out.t3sa" },
                { maxArchiveBytes: SKILL_TREE_ARCHIVE_MAX_BYTES + 1 },
              ),
            );
            assert.deepStrictEqual(
              { reason: overCapCapture.reason, unsent: overCapCapture.unsent },
              { reason: "message-too-large", unsent: true },
            );

            const longDirErr = yield* Effect.flip(
              worker.captureTree(fx.proof("long-dir"), {
                directory: { path: `/${"a".repeat(4_100)}`, identity: archiveDirLoc.identity },
                fileName: "out.t3sa",
              }),
            );
            assert.deepStrictEqual(
              { reason: longDirErr.reason, unsent: longDirErr.unsent },
              { reason: "message-too-large", unsent: true },
            );

            for (const badFileName of ["", ".", "..", "../escape", "a/b", "x".repeat(256)]) {
              const badNameErr = yield* Effect.flip(
                worker.captureTree(fx.proof("bad-name"), {
                  directory: archiveDirLoc,
                  fileName: badFileName,
                }),
              );
              assert.deepStrictEqual(
                { reason: badNameErr.reason, unsent: badNameErr.unsent },
                { reason: "invalid-job", unsent: true },
              );
            }
          }).pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              onEvent: (event) => {
                if (event.type === "spawn") preSpawns += 1;
              },
            }),
          );
          assert.strictEqual(preSpawns, 0);

          // 2. Real worker refusals: too-large capture leaves no file, existing dest refused,
          // symlinked dir/file refused, wrong dir identity refused (R-82), tampered/wrong-size/malformed archive refused before staging.
          const sourceDir = fx.path.join(fx.parent, "src-skill");
          NodeFS.mkdirSync(sourceDir);
          NodeFS.writeFileSync(fx.path.join(sourceDir, "SKILL.md"), "hello world");

          const workerScope = yield* Scope.make();
          const workerContext = yield* Layer.buildWithScope(Layer.fresh(Worker.layer), workerScope);
          const worker = Context.get(workerContext, Worker.SkillMutationWorker);

          yield* Effect.gen(function* () {
            // Over cap -> too-large and NO file created.
            const tooLarge = yield* worker.captureTree(
              fx.proof("src-skill"),
              { directory: archiveDirLoc, fileName: "never-created.t3sa" },
              { maxArchiveBytes: 35 },
            );
            assert.strictEqual(tooLarge.kind, "too-large");
            assert.isFalse(NodeFS.existsSync(fx.path.join(archiveDir, "never-created.t3sa")));

            // Existing destination file -> conflict, existing bytes untouched.
            const existingPath = fx.path.join(archiveDir, "existing.t3sa");
            NodeFS.writeFileSync(existingPath, "keep-me");
            const existingErr = yield* Effect.flip(
              worker.captureTree(fx.proof("src-skill"), {
                directory: archiveDirLoc,
                fileName: "existing.t3sa",
              }),
            );
            assert.strictEqual(existingErr.reason, "conflict");
            assert.strictEqual(NodeFS.readFileSync(existingPath, "utf8"), "keep-me");

            // Symlinked destination directory -> conflict, no file written through symlink.
            const realTargetDir = fx.path.join(fx.root, "..", "symlink-target-dir");
            const symlinkDir = fx.path.join(fx.root, "..", "symlink-archive-dir");
            NodeFS.mkdirSync(realTargetDir, { mode: 0o700 });
            NodeFS.symlinkSync(realTargetDir, symlinkDir);
            const symlinkDirErr = yield* Effect.flip(
              worker.captureTree(fx.proof("src-skill"), {
                directory: { path: symlinkDir, identity: dirLocator(realTargetDir).identity },
                fileName: "out.t3sa",
              }),
            );
            assert.strictEqual(symlinkDirErr.reason, "conflict");
            assert.deepStrictEqual(NodeFS.readdirSync(realTargetDir), []);

            // R-82: mismatched destination directory identity -> conflict, nothing written.
            const wrongDirCaptureErr = yield* Effect.flip(
              worker.captureTree(fx.proof("src-skill"), {
                directory: {
                  path: archiveDir,
                  identity: {
                    dev: archiveDirLoc.identity.dev,
                    ino: archiveDirLoc.identity.ino + 1n,
                  },
                },
                fileName: "wrong-dir-id.t3sa",
              }),
            );
            assert.strictEqual(wrongDirCaptureErr.reason, "conflict");
            assert.isUndefined(wrongDirCaptureErr.fileMayRemain);
            assert.isFalse(NodeFS.existsSync(fx.path.join(archiveDir, "wrong-dir-id.t3sa")));

            // Valid capture for publishArchive refusal checks.
            const validCaptured = yield* worker.captureTree(fx.proof("src-skill"), {
              directory: archiveDirLoc,
              fileName: "valid.t3sa",
            });
            assert.strictEqual(validCaptured.kind, "captured");
            if (validCaptured.kind !== "captured") return;

            // R-82: mismatched source directory identity on publishArchive -> conflict, nothing staged.
            const wrongDirPublishErr = yield* Effect.flip(
              worker.publishArchive(fx.proof("dest-wrong-dir"), ABSENT, OP_1, {
                directory: {
                  path: archiveDir,
                  identity: {
                    dev: archiveDirLoc.identity.dev,
                    ino: archiveDirLoc.identity.ino + 1n,
                  },
                },
                fileName: "valid.t3sa",
                sha256: validCaptured.archive.sha256,
                byteLength: validCaptured.archive.byteLength,
              }),
            );
            assert.strictEqual(wrongDirPublishErr.reason, "conflict");
            assert.deepStrictEqual(NodeFS.readdirSync(fx.root), [".agents"]);

            // Missing archive file -> conflict, nothing staged.
            const missingErr = yield* Effect.flip(
              worker.publishArchive(fx.proof("dest-missing"), ABSENT, OP_1, {
                directory: archiveDirLoc,
                fileName: "does-not-exist.t3sa",
                sha256: validCaptured.archive.sha256,
                byteLength: validCaptured.archive.byteLength,
              }),
            );
            assert.strictEqual(missingErr.reason, "conflict");
            assert.deepStrictEqual(NodeFS.readdirSync(fx.root), [".agents"]);

            // Wrong byteLength -> conflict, nothing staged.
            const wrongSizeErr = yield* Effect.flip(
              worker.publishArchive(fx.proof("dest-size"), ABSENT, OP_1, {
                directory: archiveDirLoc,
                fileName: "valid.t3sa",
                sha256: validCaptured.archive.sha256,
                byteLength: validCaptured.archive.byteLength - 1,
              }),
            );
            assert.strictEqual(wrongSizeErr.reason, "conflict");
            assert.deepStrictEqual(NodeFS.readdirSync(fx.root), [".agents"]);

            // Tampered sha256 -> conflict, nothing staged.
            const tamperedErr = yield* Effect.flip(
              worker.publishArchive(fx.proof("dest-sha"), ABSENT, OP_1, {
                directory: archiveDirLoc,
                fileName: "valid.t3sa",
                sha256: sha256Digest("wrong-archive-bytes"),
                byteLength: validCaptured.archive.byteLength,
              }),
            );
            assert.strictEqual(tamperedErr.reason, "conflict");
            assert.deepStrictEqual(NodeFS.readdirSync(fx.root), [".agents"]);

            // Symlinked archive file -> conflict (O_NOFOLLOW), nothing staged.
            const linkedFile = fx.path.join(archiveDir, "linked.t3sa");
            NodeFS.symlinkSync(fx.path.join(archiveDir, "valid.t3sa"), linkedFile);
            const symlinkFileErr = yield* Effect.flip(
              worker.publishArchive(fx.proof("dest-symlink"), ABSENT, OP_1, {
                directory: archiveDirLoc,
                fileName: "linked.t3sa",
                sha256: validCaptured.archive.sha256,
                byteLength: validCaptured.archive.byteLength,
              }),
            );
            assert.strictEqual(symlinkFileErr.reason, "conflict");
            assert.deepStrictEqual(NodeFS.readdirSync(fx.root), [".agents"]);

            // Malformed archive bytes with matching valid sha256 & byteLength -> conflict, nothing staged.
            const malformedBytes = Buffer.from("NOT-A-VALID-ARCHIVE", "utf8");
            NodeFS.writeFileSync(fx.path.join(archiveDir, "malformed.t3sa"), malformedBytes);
            const malformedErr = yield* Effect.flip(
              worker.publishArchive(fx.proof("dest-malformed"), ABSENT, OP_1, {
                directory: archiveDirLoc,
                fileName: "malformed.t3sa",
                sha256: sha256Digest(malformedBytes),
                byteLength: malformedBytes.byteLength,
              }),
            );
            assert.strictEqual(malformedErr.reason, "conflict");
            assert.deepStrictEqual(NodeFS.readdirSync(fx.root), [".agents"]);
          }).pipe(Effect.ensuring(Scope.close(workerScope, Exit.void)));

          // 3. Direct IPC check proves the child independently enforces archive byteLength bounds.
          const executable = yield* HostProcess.ExecutablePath;
          const isExecutable = yield* HostProcess.IsExecutable;
          const launch = Worker.resolveSkillMutationWorkerLaunch({ executable, isExecutable });
          const childReply = yield* Effect.promise(
            () =>
              new Promise<WorkerMain.SkillMutationWorkerMessage>((resolve, reject) => {
                const child = NodeChildProcess.spawn(launch.command, [...launch.args], {
                  cwd: launch.cwd,
                  env: launch.env,
                  serialization: "advanced",
                  stdio: ["ignore", "ignore", "ignore", "ipc"],
                });
                child.once("error", reject);
                child.on("message", (msg: WorkerMain.SkillMutationWorkerMessage) => {
                  if (msg.type === "ready") {
                    child.send({
                      type: "job",
                      id: 1,
                      job: {
                        op: "publishArchive",
                        proof: fx.proof("direct-over-cap"),
                        expected: ABSENT,
                        operationId: OP_1,
                        archive: {
                          directory: archiveDirLoc,
                          fileName: "huge.t3sa",
                          sha256: sha256Digest("x"),
                          byteLength: SKILL_TREE_ARCHIVE_MAX_BYTES + 1,
                        },
                      },
                    });
                  } else if (msg.type === "result") {
                    child.once("exit", () => resolve(msg));
                    child.disconnect();
                  }
                });
              }),
          );
          assert.strictEqual(childReply.type, "result");
          if (childReply.type === "result" && !childReply.ok) {
            assert.strictEqual(childReply.error.reason, "message-too-large");
          } else {
            assert.fail("expected message-too-large from child");
          }

          // 4. Mid-write EIO cleans up the partial archive file, initial fstat failure closes the descriptor
          // and reports fileMayRemain without an unchecked unlink (R-82 / P3-1), failed capture closes every
          // descriptor, and captureTree/publishArchive succeed even when umask probe fails.
          const workerMainUrl = NodeURL.pathToFileURL(
            NodeURL.fileURLToPath(new URL("./skillMutationWorkerMain.ts", import.meta.url)),
          ).href;
          const nativeUrl = NodeURL.pathToFileURL(
            NodeURL.fileURLToPath(new URL("./skillTreeNative.ts", import.meta.url)),
          ).href;
          const leakedMarker = fx.path.join(archiveDir, "leaked.txt");
          const foldedDir = fx.path.join(fx.parent, "folded-skill");
          NodeFS.mkdirSync(foldedDir);
          NodeFS.writeFileSync(fx.path.join(foldedDir, "backing-a"), "a");
          NodeFS.writeFileSync(fx.path.join(foldedDir, "backing-b"), "b");
          const foldedIno = NodeFS.statSync(foldedDir, { bigint: true }).ino.toString();
          yield* Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            // Failed capture (missing leaf) leaves no file and closes all descriptors.
            const missingLeafErr = yield* Effect.flip(
              worker.captureTree(fx.proof("does-not-exist"), {
                directory: archiveDirLoc,
                fileName: "missing-leaf.t3sa",
              }),
            );
            assert.strictEqual(missingLeafErr.reason, "conflict");
            assert.isUndefined(missingLeafErr.fileMayRemain);
            assert.isFalse(NodeFS.existsSync(fx.path.join(archiveDir, "missing-leaf.t3sa")));

            // Folded sibling collision (R-81) returns typed not-reproducible and writes no file.
            const notReproducible = yield* worker.captureTree(fx.proof("folded-skill"), {
              directory: archiveDirLoc,
              fileName: "folded-never-written.t3sa",
            });
            assert.deepStrictEqual(notReproducible, {
              kind: "not-reproducible",
              reason: "folded-sibling-collision",
              path: "notes",
              conflictingPath: "Notes",
            });
            assert.isFalse(
              NodeFS.existsSync(fx.path.join(archiveDir, "folded-never-written.t3sa")),
            );

            // Mid-write EIO on fail-write.t3sa returns io, unlinks the partial archive file, and does not set fileMayRemain.
            const writeIoErr = yield* Effect.flip(
              worker.captureTree(fx.proof("src-skill"), {
                directory: archiveDirLoc,
                fileName: "fail-write.t3sa",
              }),
            );
            assert.strictEqual(writeIoErr.reason, "io");
            assert.isUndefined(writeIoErr.fileMayRemain);
            assert.isFalse(NodeFS.existsSync(fx.path.join(archiveDir, "fail-write.t3sa")));

            // P3-1 / R-82: one-shot fstat failure after exclusive create closes the descriptor,
            // performs NO unchecked unlink, and reports fileMayRemain: true.
            const statIoErr = yield* Effect.flip(
              worker.captureTree(fx.proof("src-skill"), {
                directory: archiveDirLoc,
                fileName: "fail-stat.t3sa",
              }),
            );
            assert.strictEqual(statIoErr.reason, "io");
            assert.strictEqual(statIoErr.fileMayRemain, true);
            assert.isTrue(NodeFS.existsSync(fx.path.join(archiveDir, "fail-stat.t3sa")));

            // Normal capture + publishArchive succeed even though readCopyMask threw.
            const okCap = yield* worker.captureTree(fx.proof("src-skill"), {
              directory: archiveDirLoc,
              fileName: "no-umask.t3sa",
            });
            assert.strictEqual(okCap.kind, "captured");
            if (okCap.kind === "captured") {
              const okPub = yield* worker.publishArchive(fx.proof("no-umask-dest"), ABSENT, OP_3, {
                directory: archiveDirLoc,
                fileName: "no-umask.t3sa",
                sha256: okCap.archive.sha256,
                byteLength: okCap.archive.byteLength,
              });
              assert.strictEqual(okPub.descriptorDigest, okCap.image.descriptorDigest);
            }
          }).pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              launch: () => ({
                command: executable,
                args: [
                  "--input-type=module",
                  "-e",
                  `
                  import * as NodeFS from "node:fs";
                  import { runSkillMutationWorker } from ${JSON.stringify(workerMainUrl)};
                  import { openSkillTreeNative, SkillTreeNativeError } from ${JSON.stringify(nativeUrl)};
                  const openFds = new Set();
                  const foldedIno = BigInt(${JSON.stringify(foldedIno)});
                  let failFd = -1;
                  let failStatFd = -1;
                  process.on("exit", () => {
                    if (openFds.size > 0) NodeFS.writeFileSync(${JSON.stringify(leakedMarker)}, String(openFds.size));
                  });
                  await runSkillMutationWorker({
                    readCopyMask: () => { throw new Error("umask unavailable"); },
                    loadNative: (platform, arch) => {
                      const lib = openSkillTreeNative(platform, arch);
                      const track = (fd) => { openFds.add(fd); return fd; };
                      const mapFolded = (n) => (n === "Notes" ? "backing-a" : n === "notes" ? "backing-b" : n);
                      return {
                        [Symbol.dispose]: () => lib[Symbol.dispose](),
                        native: {
                          ...lib.native,
                          *names(fd, options) {
                            if (lib.native.stat(fd).ino === foldedIno) {
                              yield "Notes";
                              yield "notes";
                              return;
                            }
                            yield* lib.native.names(fd, options);
                          },
                          statAt: (d, n) =>
                            lib.native.statAt(d, lib.native.stat(d).ino === foldedIno ? mapFolded(n) : n),
                          stat: (fd) => {
                            if (fd === failStatFd) {
                              failStatFd = -1;
                              throw new SkillTreeNativeError({ call: "fstat", reason: "io", code: "EIO" });
                            }
                            return lib.native.stat(fd);
                          },
                          openRoot: (p) => track(lib.native.openRoot(p)),
                          openDirectory: (d, n) => track(lib.native.openDirectory(d, n)),
                          openFile: (d, n) =>
                            track(lib.native.openFile(d, lib.native.stat(d).ino === foldedIno ? mapFolded(n) : n)),
                          create: (d, n, m) => {
                            const fd = track(lib.native.create(d, n, m));
                            if (n === "fail-write.t3sa") failFd = fd;
                            if (n === "fail-stat.t3sa") failStatFd = fd;
                            return fd;
                          },
                          write: (fd, bytes) => {
                            if (fd === failFd) {
                              lib.native.write(fd, bytes.subarray(0, 4));
                              throw new SkillTreeNativeError({ call: "write", reason: "io", code: "EIO" });
                            }
                            return lib.native.write(fd, bytes);
                          },
                          close: (fd) => {
                            openFds.delete(fd);
                            if (fd === failFd) failFd = -1;
                            if (fd === failStatFd) failStatFd = -1;
                            lib.native.close(fd);
                          },
                        },
                      };
                    },
                  });
                  `,
                ],
                cwd: "/",
                env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
              }),
            }),
          );
          assert.isFalse(NodeFS.existsSync(leakedMarker));

          // 5. R-80: with an artificially small reply cap, neither captureTree nor publishArchive
          // writes a file, creates a stage, or modifies the checkout before failing result-undeliverable.
          yield* Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            const capErr = yield* Effect.flip(
              worker.captureTree(fx.proof("src-skill"), {
                directory: archiveDirLoc,
                fileName: "undeliverable-cap.t3sa",
              }),
            );
            assert.strictEqual(capErr.reason, "result-undeliverable");
            assert.isFalse(NodeFS.existsSync(fx.path.join(archiveDir, "undeliverable-cap.t3sa")));

            const savedBytes = NodeFS.readFileSync(fx.path.join(archiveDir, "valid.t3sa"));
            const pubErr = yield* Effect.flip(
              worker.publishArchive(fx.proof("undeliverable-pub"), ABSENT, OP_1, {
                directory: archiveDirLoc,
                fileName: "valid.t3sa",
                sha256: sha256Digest(savedBytes),
                byteLength: savedBytes.byteLength,
              }),
            );
            assert.strictEqual(pubErr.reason, "result-undeliverable");
            assert.deepStrictEqual(NodeFS.readdirSync(fx.root), [".agents"]);
            assert.isFalse(NodeFS.existsSync(fx.path.join(fx.parent, "undeliverable-pub")));
          }).pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              launch: () => ({
                command: executable,
                args: [
                  "--input-type=module",
                  "-e",
                  `import { runSkillMutationWorker } from ${JSON.stringify(workerMainUrl)}; await runSkillMutationWorker({ maxReplyBytes: 512 });`,
                ],
                cwd: "/",
                env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
              }),
            }),
          );
        }),
      ),
  );

  it.live(
    "publishArchive, observe, quarantine, restore, captureTree and verifyArchive deliver bounded summary replies for the long-path tree whose paths exceed the reply cap, while observeEntries and tight reply budgets refuse without mutating disk (R-80)",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const platform = yield* HostProcess.Platform;
          const architecture = yield* HostProcess.Architecture;
          const executable = yield* HostProcess.ExecutablePath;
          const fx = yield* makeFixture();
          const archiveDir = fx.path.join(fx.root, "..", "long-path-archives");
          NodeFS.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
          const archiveDirLoc = dirLocator(archiveDir);

          // QA's exact shape: 450 branches * 16 levels = 7,201 directories, 14,202,030 B encoded,
          // 14,130,000 B of path strings alone (> 12,260,736 B default reply cap).
          const paths = [""];
          for (let branch = 0; branch < 450; branch += 1) {
            let current = String(branch).padStart(3, "0").padEnd(230, "a");
            paths.push(current);
            for (let depth = 1; depth < 16; depth += 1) {
              current += `/${"b".repeat(230)}`;
              paths.push(current);
            }
          }
          const encoded = encodeSkillTreeArchive(
            paths.map(
              (entryPath) => ({ kind: "directory", path: entryPath, mode: 0o700 }) as const,
            ),
          );
          assert.isTrue(encoded.ok);
          if (!encoded.ok) return;
          assert.strictEqual(encoded.archive.byteLength, 14_202_030);
          const sumPathBytes = paths.reduce(
            (sum, entryPath) => sum + Buffer.byteLength(entryPath),
            0,
          );
          assert.strictEqual(sumPathBytes, 14_130_000);
          assert.isAbove(sumPathBytes, WorkerMain.SKILL_WORKER_MAX_REPLY_BYTES);

          NodeFS.writeFileSync(fx.path.join(archiveDir, "long-paths.t3sa"), encoded.archive.bytes, {
            mode: 0o600,
          });

          const removeDeepTree = (parentDir: string, leafName: string) => {
            using lib = openSkillTreeNative(platform, architecture);
            const { native } = lib;
            const parentFd = native.openRoot(parentDir);
            const removeDir = (dirFd: number, name: string) => {
              const childFd = native.openDirectory(dirFd, name);
              try {
                for (const child of native.names(childFd)) {
                  removeDir(childFd, child);
                }
              } finally {
                native.close(childFd);
              }
              native.unlink(dirFd, name, "directory");
            };
            try {
              if (native.statAt(parentFd, leafName) !== null) {
                removeDir(parentFd, leafName);
              }
            } finally {
              native.close(parentFd);
            }
          };

          const workerScope = yield* Scope.make();
          const workerContext = yield* Layer.buildWithScope(Layer.fresh(Worker.layer), workerScope);
          const worker = Context.get(workerContext, Worker.SkillMutationWorker);

          yield* Effect.gen(function* () {
            const published = yield* worker.publishArchive(fx.proof("long-paths"), ABSENT, OP_1, {
              directory: archiveDirLoc,
              fileName: "long-paths.t3sa",
              sha256: encoded.archive.sha256,
              byteLength: encoded.archive.byteLength,
            });
            assert.strictEqual(published.kind, "tree-summary");
            assert.isFalse("entries" in published);
            assert.strictEqual(published.entryCount, 7_201);
            assert.strictEqual(published.fileCount, 0);
            assert.strictEqual(published.directoryCount, 7_201);
            assert.strictEqual(published.totalBytes, 0);

            const observedLeaf = yield* worker.observe(fx.proof("long-paths"));
            assert.strictEqual(observedLeaf.kind, "tree-summary");
            assert.isFalse("entries" in observedLeaf);
            assert.deepStrictEqual(observedLeaf, published);

            const quarantined = yield* worker.quarantine(
              fx.proof("long-paths"),
              { identity: published.identity, digest: published.digest },
              OP_2,
            );
            assert.strictEqual(quarantined.kind, "tree-summary");
            assert.isFalse("entries" in quarantined);
            assert.deepStrictEqual(quarantined, published);

            const observedQuarantine = yield* worker.observe(fx.setupProof(), {
              kind: "quarantine",
              operationId: OP_2,
            });
            assert.strictEqual(observedQuarantine.kind, "tree-summary");
            assert.deepStrictEqual(observedQuarantine, quarantined);

            const restored = yield* worker.restore(fx.proof("long-paths"), ABSENT, OP_2, {
              identity: quarantined.identity,
              digest: quarantined.digest,
            });
            assert.strictEqual(restored.kind, "tree-summary");
            assert.isFalse("entries" in restored);
            assert.deepStrictEqual(restored, published);

            const observedRestored = yield* worker.observe(fx.proof("long-paths"));
            assert.deepStrictEqual(observedRestored, restored);

            const captured = yield* worker.captureTree(fx.proof("long-paths"), {
              directory: archiveDirLoc,
              fileName: "long-paths-recaptured.t3sa",
            });
            assert.strictEqual(captured.kind, "captured");
            if (captured.kind !== "captured") return;
            assert.strictEqual(captured.archive.sha256, encoded.archive.sha256);
            assert.strictEqual(captured.archive.byteLength, encoded.archive.byteLength);
            assert.strictEqual(captured.image.kind, "tree-summary");
            assert.isFalse("entries" in captured.image);
            assert.deepStrictEqual(captured.image, published);

            const verified = yield* worker.verifyArchive({
              directory: archiveDirLoc,
              fileName: "long-paths-recaptured.t3sa",
              sha256: captured.archive.sha256,
              byteLength: captured.archive.byteLength,
            });
            assert.deepStrictEqual(verified, {
              ok: true,
              version: 1,
              sha256: encoded.archive.sha256,
              byteLength: encoded.archive.byteLength,
              entryCount: 7_201,
              fileCount: 0,
              directoryCount: 7_201,
              totalBytes: 0,
            });

            // Read-only observeEntries refuses undeliverable oversized entry lists without mutating disk.
            const entriesErr = yield* Effect.flip(worker.observeEntries(fx.proof("long-paths")));
            assert.strictEqual(entriesErr.reason, "result-undeliverable");
            assert.deepStrictEqual(yield* worker.observe(fx.proof("long-paths")), published);

            // R-80 pre-mutation reply-fit gate on quarantine & restore: tight maxReplyBytes refuses before moving anything.
            const smallTree = yield* worker.publishCopy(
              fx.proof("tight-reply-skill"),
              ABSENT,
              OP_3,
              smallCopyPlan(),
            );
            const workerMainUrl = NodeURL.pathToFileURL(
              NodeURL.fileURLToPath(new URL("./skillMutationWorkerMain.ts", import.meta.url)),
            ).href;
            yield* Effect.gen(function* () {
              const tightWorker = yield* Worker.SkillMutationWorker;
              const tightQuarantineErr = yield* Effect.flip(
                tightWorker.quarantine(
                  fx.proof("tight-reply-skill"),
                  { identity: smallTree.identity, digest: smallTree.digest },
                  OP_4,
                ),
              );
              assert.strictEqual(tightQuarantineErr.reason, "result-undeliverable");
            }).pipe(
              Effect.provide(Layer.fresh(Worker.layer)),
              Effect.provideService(Worker.SkillMutationWorkerConfig, {
                launch: () => ({
                  command: executable,
                  args: [
                    "--input-type=module",
                    "-e",
                    `import { runSkillMutationWorker } from ${JSON.stringify(workerMainUrl)}; await runSkillMutationWorker({ maxReplyBytes: 128 });`,
                  ],
                  cwd: "/",
                  env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
                }),
              }),
            );
            // Leaf was never moved into quarantine.
            assert.strictEqual(
              (yield* worker.observe(fx.proof("tight-reply-skill"))).kind,
              "tree-summary",
            );
            assert.deepStrictEqual(
              yield* worker.dispatch({ op: "listLeftovers", proof: fx.setupProof() }),
              [],
            );

            // Now quarantine with normal worker, then prove tight-reply restore refuses before moving quarantine back.
            const smallQuarantined = yield* worker.quarantine(
              fx.proof("tight-reply-skill"),
              { identity: smallTree.identity, digest: smallTree.digest },
              OP_4,
            );
            yield* Effect.gen(function* () {
              const tightWorker = yield* Worker.SkillMutationWorker;
              const tightRestoreErr = yield* Effect.flip(
                tightWorker.restore(fx.proof("tight-reply-skill"), ABSENT, OP_4, {
                  identity: smallQuarantined.identity,
                  digest: smallQuarantined.digest,
                }),
              );
              assert.strictEqual(tightRestoreErr.reason, "result-undeliverable");
            }).pipe(
              Effect.provide(Layer.fresh(Worker.layer)),
              Effect.provideService(Worker.SkillMutationWorkerConfig, {
                launch: () => ({
                  command: executable,
                  args: [
                    "--input-type=module",
                    "-e",
                    `import { runSkillMutationWorker } from ${JSON.stringify(workerMainUrl)}; await runSkillMutationWorker({ maxReplyBytes: 128 });`,
                  ],
                  cwd: "/",
                  env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
                }),
              }),
            );
            assert.deepStrictEqual(yield* worker.observe(fx.proof("tight-reply-skill")), ABSENT);
            assert.deepStrictEqual(
              yield* worker.dispatch({ op: "listLeftovers", proof: fx.setupProof() }),
              [{ kind: "quarantine", operationId: OP_4 }],
            );
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                removeDeepTree(fx.parent, "long-paths");
                removeDeepTree(fx.root, `.t3-skill-stage-${OP_1}`);
                removeDeepTree(fx.root, `.t3-skill-quarantine-${OP_2}`);
              }).pipe(Effect.andThen(Scope.close(workerScope, Exit.void))),
            ),
          );
        }),
      ),
  );

  it.live(
    "verifyArchive proves valid archives off-loop and rejects truncated, foreign, symlinked, hard-linked, wrong-digest and out-of-bounds files",
    () =>
      withNode(
        Effect.gen(function* () {
          if (!(yield* isPosixHost)) return;
          const executable = yield* HostProcess.ExecutablePath;
          const fx = yield* makeFixture();
          const archiveDir = fx.path.join(fx.root, "..", "verify-archives");
          NodeFS.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
          const archiveDirLoc = dirLocator(archiveDir);

          // Build one valid T3SKARC v1 archive containing a directory and two files.
          const skillMd = new TextEncoder().encode("---\nname: demo\n---\nhello\n");
          const scriptBytes = new TextEncoder().encode("#!/bin/sh\necho ok\n");
          const encoded = encodeSkillTreeArchive([
            { kind: "directory", path: "", mode: 0o755 },
            { kind: "file", path: "SKILL.md", mode: 0o644, bytes: skillMd },
            { kind: "directory", path: "bin", mode: 0o755 },
            { kind: "file", path: "bin/run.sh", mode: 0o755, bytes: scriptBytes },
          ]);
          assert.isTrue(encoded.ok);
          if (!encoded.ok) return;

          const validPath = fx.path.join(archiveDir, "valid.bin");
          NodeFS.writeFileSync(validPath, encoded.archive.bytes, { mode: 0o600 });

          // Truncated file (physical file shorter than archive).
          const truncatedBytes = encoded.archive.bytes.subarray(0, encoded.archive.byteLength - 5);
          const truncatedPath = fx.path.join(archiveDir, "truncated.bin");
          NodeFS.writeFileSync(truncatedPath, truncatedBytes, { mode: 0o600 });

          // Foreign non-T3SKARC file with matching size and sha256.
          const foreignBytes = Buffer.from("NOT-A-SKILL-TREE-ARCHIVE-PAYLOAD", "utf8");
          const foreignPath = fx.path.join(archiveDir, "foreign.bin");
          NodeFS.writeFileSync(foreignPath, foreignBytes, { mode: 0o600 });

          // Symlink, hard-linked regular file, and directory entries.
          const symlinkPath = fx.path.join(archiveDir, "symlink.bin");
          NodeFS.symlinkSync(validPath, symlinkPath);
          const hardLinkedPrimary = fx.path.join(archiveDir, "hardlinked.bin");
          const hardLinkedAlias = fx.path.join(archiveDir, "hardlinked-alias.bin");
          NodeFS.writeFileSync(hardLinkedPrimary, encoded.archive.bytes, { mode: 0o600 });
          NodeFS.linkSync(hardLinkedPrimary, hardLinkedAlias);
          const dirEntryPath = fx.path.join(archiveDir, "directory.bin");
          NodeFS.mkdirSync(dirEntryPath, { mode: 0o700 });

          // 1. Pre-dispatch bounds refuse before spawning any child.
          let preSpawns = 0;
          yield* Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            const overCap = yield* Effect.flip(
              worker.verifyArchive({
                directory: archiveDirLoc,
                fileName: "valid.bin",
                sha256: encoded.archive.sha256,
                byteLength: SKILL_TREE_ARCHIVE_MAX_BYTES + 1,
              }),
            );
            assert.deepStrictEqual(
              { reason: overCap.reason, unsent: overCap.unsent },
              { reason: "message-too-large", unsent: true },
            );

            const badName = yield* Effect.flip(
              worker.verifyArchive({
                directory: archiveDirLoc,
                fileName: "../escape.bin",
                sha256: encoded.archive.sha256,
                byteLength: encoded.archive.byteLength,
              }),
            );
            assert.deepStrictEqual(
              { reason: badName.reason, unsent: badName.unsent },
              { reason: "invalid-job", unsent: true },
            );
          }).pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              onEvent: (event) => {
                if (event.type === "spawn") preSpawns += 1;
              },
            }),
          );
          assert.strictEqual(preSpawns, 0);

          // 2. Real worker verifies valid archive and rejects every tampered/corrupt/foreign case.
          const workerScope = yield* Scope.make();
          const workerContext = yield* Layer.buildWithScope(Layer.fresh(Worker.layer), workerScope);
          const worker = Context.get(workerContext, Worker.SkillMutationWorker);
          yield* Effect.gen(function* () {
            const ok = yield* worker.verifyArchive({
              directory: archiveDirLoc,
              fileName: "valid.bin",
              // Digest issued by the pre-birth-time v1 encoder for this fixture.
              sha256: "sha256:27835c8707e0108311213878f90dc2f3b4ce0861fb1bea8df56e805af1d516bb",
              byteLength: encoded.archive.byteLength,
            });
            assert.deepStrictEqual(ok, {
              ok: true,
              version: 1,
              sha256: encoded.archive.sha256,
              byteLength: encoded.archive.byteLength,
              entryCount: 4,
              fileCount: 2,
              directoryCount: 2,
              totalBytes: skillMd.byteLength + scriptBytes.byteLength,
            });

            // Physical truncation relative to declared byteLength -> size-mismatch.
            const truncatedSize = yield* worker.verifyArchive({
              directory: archiveDirLoc,
              fileName: "truncated.bin",
              sha256: encoded.archive.sha256,
              byteLength: encoded.archive.byteLength,
            });
            assert.deepStrictEqual(truncatedSize, { ok: false, reason: "size-mismatch" });

            // Truncated archive whose digest and length match the truncated bytes -> invalid-archive(truncated).
            const truncatedFrame = yield* worker.verifyArchive({
              directory: archiveDirLoc,
              fileName: "truncated.bin",
              sha256: sha256Digest(truncatedBytes),
              byteLength: truncatedBytes.byteLength,
            });
            assert.deepStrictEqual(truncatedFrame, {
              ok: false,
              reason: "invalid-archive",
              archiveReason: "truncated",
            });

            // Foreign non-T3SKARC file whose digest and length match -> invalid-archive(invalid-magic).
            const foreign = yield* worker.verifyArchive({
              directory: archiveDirLoc,
              fileName: "foreign.bin",
              sha256: sha256Digest(foreignBytes),
              byteLength: foreignBytes.byteLength,
            });
            assert.deepStrictEqual(foreign, {
              ok: false,
              reason: "invalid-archive",
              archiveReason: "invalid-magic",
            });

            // Wrong digest on a valid archive of exact declared size -> digest-mismatch.
            const wrongDigest = yield* worker.verifyArchive({
              directory: archiveDirLoc,
              fileName: "valid.bin",
              sha256: sha256Digest("wrong-digest"),
              byteLength: encoded.archive.byteLength,
            });
            assert.deepStrictEqual(wrongDigest, { ok: false, reason: "digest-mismatch" });

            // Symlink, hard-linked regular file, and directory -> invalid-file.
            for (const invalidName of ["symlink.bin", "hardlinked.bin", "directory.bin"] as const) {
              const invalid = yield* worker.verifyArchive({
                directory: archiveDirLoc,
                fileName: invalidName,
                sha256: encoded.archive.sha256,
                byteLength: encoded.archive.byteLength,
              });
              assert.deepStrictEqual(invalid, { ok: false, reason: "invalid-file" }, invalidName);
            }

            // Missing file -> missing.
            const missing = yield* worker.verifyArchive({
              directory: archiveDirLoc,
              fileName: "missing.bin",
              sha256: encoded.archive.sha256,
              byteLength: encoded.archive.byteLength,
            });
            assert.deepStrictEqual(missing, { ok: false, reason: "missing" });

            // Mismatched directory identity -> directory-mismatch.
            const wrongDir = yield* worker.verifyArchive({
              directory: {
                path: archiveDir,
                identity: { dev: archiveDirLoc.identity.dev, ino: archiveDirLoc.identity.ino + 1n },
              },
              fileName: "valid.bin",
              sha256: encoded.archive.sha256,
              byteLength: encoded.archive.byteLength,
            });
            assert.deepStrictEqual(wrongDir, { ok: false, reason: "directory-mismatch" });

            // R-85 sharpened: discard with archive verifies the archive inside the job before
            // native deletion, keeping quarantine intact on missing/unreadable/truncated/corrupt
            // archives and deleting it only once the saved archive verifies.
            const publishedForDiscard = yield* worker.publishCopy(
              fx.proof("discard-verify"),
              ABSENT,
              OP_1,
              smallCopyPlan(),
            );
            const quarantinedForDiscard = yield* worker.quarantine(
              fx.proof("discard-verify"),
              {
                identity: publishedForDiscard.identity,
                digest: publishedForDiscard.digest,
              },
              OP_2,
            );
            const quarantineSlotPath = fx.path.join(fx.root, `.t3-skill-quarantine-${OP_2}`);
            const quarantineIno = NodeFS.statSync(quarantineSlotPath, { bigint: true }).ino;
            const unreadablePath = fx.path.join(archiveDir, "unreadable-discard.bin");
            NodeFS.writeFileSync(unreadablePath, encoded.archive.bytes);
            NodeFS.chmodSync(unreadablePath, 0o000);
            try {
              const discardBadCases = [
                {
                  label: "missing",
                  fileName: "missing.bin",
                  sha256: encoded.archive.sha256,
                  byteLength: encoded.archive.byteLength,
                  expectedReason: "repair-required",
                },
                {
                  label: "truncated",
                  fileName: "truncated.bin",
                  sha256: encoded.archive.sha256,
                  byteLength: encoded.archive.byteLength,
                  expectedReason: "repair-required",
                },
                {
                  label: "wrong-digest",
                  fileName: "valid.bin",
                  sha256: sha256Digest("wrong-digest"),
                  byteLength: encoded.archive.byteLength,
                  expectedReason: "repair-required",
                },
                {
                  label: "foreign-invalid-magic",
                  fileName: "foreign.bin",
                  sha256: sha256Digest(foreignBytes),
                  byteLength: foreignBytes.byteLength,
                  expectedReason: "repair-required",
                },
                {
                  label: "unreadable",
                  fileName: "unreadable-discard.bin",
                  sha256: encoded.archive.sha256,
                  byteLength: encoded.archive.byteLength,
                  expectedReason: "io",
                },
              ] as const;
              for (const bad of discardBadCases) {
                const failed = yield* Effect.flip(
                  worker.dispatch({
                    op: "discard",
                    proof: fx.setupProof(),
                    expected: {
                      identity: quarantinedForDiscard.identity,
                      digest: quarantinedForDiscard.digest,
                    },
                    operationId: OP_2,
                    archive: {
                      directory: archiveDirLoc,
                      fileName: bad.fileName,
                      sha256: bad.sha256,
                      byteLength: bad.byteLength,
                    },
                  }),
                );
                assert.strictEqual(failed.reason, bad.expectedReason, bad.label);
                assert.isTrue(NodeFS.existsSync(quarantineSlotPath), bad.label);
                assert.strictEqual(
                  NodeFS.statSync(quarantineSlotPath, { bigint: true }).ino,
                  quarantineIno,
                  bad.label,
                );
              }
            } finally {
              NodeFS.chmodSync(unreadablePath, 0o600);
            }
            const discardValid = yield* worker.dispatch({
              op: "discard",
              proof: fx.setupProof(),
              expected: {
                identity: quarantinedForDiscard.identity,
                digest: quarantinedForDiscard.digest,
              },
              operationId: OP_2,
              archive: {
                directory: archiveDirLoc,
                fileName: "valid.bin",
                sha256: encoded.archive.sha256,
                byteLength: encoded.archive.byteLength,
              },
            });
            assert.deepStrictEqual(discardValid, ABSENT);
            assert.isFalse(NodeFS.existsSync(quarantineSlotPath));
          }).pipe(Effect.ensuring(Scope.close(workerScope, Exit.void)));

          // 3. R-80 reply-fit gate refuses before opening the file, and verifyArchive needs no copyMask.
          const workerMainUrl = NodeURL.pathToFileURL(
            NodeURL.fileURLToPath(new URL("./skillMutationWorkerMain.ts", import.meta.url)),
          ).href;
          const openedMarker = fx.path.join(archiveDir, "should-not-open.txt");
          yield* Effect.gen(function* () {
            const worker = yield* Worker.SkillMutationWorker;
            const tightReply = yield* Effect.flip(
              worker.verifyArchive({
                directory: archiveDirLoc,
                fileName: "valid.bin",
                sha256: encoded.archive.sha256,
                byteLength: encoded.archive.byteLength,
              }),
            );
            assert.strictEqual(tightReply.reason, "result-undeliverable");
            assert.isFalse(NodeFS.existsSync(openedMarker));
          }).pipe(
            Effect.provide(Layer.fresh(Worker.layer)),
            Effect.provideService(Worker.SkillMutationWorkerConfig, {
              launch: () => ({
                command: executable,
                args: [
                  "--input-type=module",
                  "-e",
                  `
                    import * as NodeFS from "node:fs";
                    import { runSkillMutationWorker } from ${JSON.stringify(workerMainUrl)};
                    await runSkillMutationWorker({
                      maxReplyBytes: 64,
                      readCopyMask: () => { throw new Error("umask unavailable"); },
                      loadNative: () => {
                        NodeFS.writeFileSync(${JSON.stringify(openedMarker)}, "opened");
                        throw new Error("should not open");
                      },
                    });
                  `,
                ],
                cwd: "/",
                env: { ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin:/bin" },
              }),
            }),
          );
        }),
      ),
  );
});
