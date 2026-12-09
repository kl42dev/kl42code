// @effect-diagnostics-next-line nodeBuiltinImport:off -- Create a physical symlink hard link on both hosts.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous fixture changes at the native call boundary.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts";
import {
  SkillOperationId,
  SkillOperationRequestId,
  SkillOperationTargetIdentity,
} from "@t3tools/contracts/skillOperations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as Tree from "./SkillMutationTree.ts";
import type {
  ParkTreeMove,
  ProvedParkEndpoints,
  ProvedParkParent,
  ProvedSetupParents,
  ProvedTarget,
} from "./SkillMutationTarget.ts";
import { sha256Digest } from "../library/libraryRevision.ts";
import { SKILL_MATERIALIZATION_LIMITS as limits } from "../library/librarySkillMaterializationPlan.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as Journal from "./SkillOperationJournal.ts";
import { SKILL_TREE_ARCHIVE_MAX_ENTRIES, encodeSkillTreeArchive } from "./skillTreeArchive.ts";
import { openSkillTreeNative, SkillTreeNativeError } from "./skillTreeNative.ts";
import { linkImage as encodeLinkImage } from "./skillTreeObservation.ts";
import {
  alterParkStats,
  parkIdentityReader,
  withoutParkBirthTime,
} from "./skillParkIdentity.fixture.ts";

const absent = { kind: "absent" } as const;
const opId = SkillOperationId.make("a".repeat(32));

const fixture = Effect.fn("SkillMutationTree.testFixture")(function* (
  parents: "missing" | "partial" | "present" = "present",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-b3-" }));
  const root = path.join(temp, "checkout");
  const agents = path.join(root, ".agents");
  const parent = path.join(agents, "skills");
  const heldAgents = path.join(root, ".held");
  const heldParent = path.join(heldAgents, "skills");
  const decoy = path.join(temp, "decoy");
  const decoyParent = path.join(decoy, "skills");
  const materialized = path.join(temp, "materialized");
  const successor = path.join(temp, "successor");
  const leaf = "review";
  const location = path.join(parent, leaf);
  yield* fs.makeDirectory(decoyParent, { recursive: true });
  yield* fs.makeDirectory(materialized);
  yield* fs.makeDirectory(successor);
  yield* fs.makeDirectory(parents === "present" ? parent : parents === "partial" ? agents : root, {
    recursive: true,
  });
  const directory = (pathname: string) => {
    const stat = NodeFS.lstatSync(pathname, { bigint: true });
    return { path: pathname, identity: { dev: stat.dev, ino: stat.ino } };
  };
  const setupProof = (): ProvedSetupParents => ({
    boundary: directory(root),
    parents: [
      NodeFS.existsSync(agents) ? directory(agents) : null,
      NodeFS.existsSync(parent) ? directory(parent) : null,
    ],
    targetIdentity: SkillOperationTargetIdentity.make("setup-target"),
  });
  const proof = (name = leaf): ProvedTarget => {
    const location = path.join(parent, name);
    const stat = NodeFS.lstatSync(location, { bigint: true, throwIfNoEntry: false });
    return {
      rootKind: ".agents/skills",
      boundary: directory(root),
      parents: [directory(agents), directory(parent)],
      parent: directory(parent),
      leaf: name,
      entry:
        stat === undefined
          ? absent
          : {
              kind: "present",
              type: stat.isSymbolicLink()
                ? "SymbolicLink"
                : stat.isDirectory()
                  ? "Directory"
                  : "File",
              identity: { dev: stat.dev, ino: stat.ino },
              ...(stat.isSymbolicLink() && { linkTarget: NodeFS.readlinkSync(location) }),
            },
      sourceDefinition: null,
      projectId: null,
      checkoutKey: null,
      git: { kind: "none", reason: "environment" },
      projectWideLink: "unavailable",
      operationClasses: ["filesystem"],
      targetIdentity: SkillOperationTargetIdentity.make("target"),
      observedAt: "test",
    };
  };
  const swap = () => {
    NodeFS.renameSync(agents, heldAgents);
    NodeFS.symlinkSync(decoy, agents);
  };
  return {
    fs,
    path,
    temp,
    root,
    agents,
    parent,
    heldAgents,
    heldParent,
    decoy,
    decoyParent,
    materialized,
    successor,
    leaf,
    location,
    proof,
    setupProof,
    directory,
    swap,
  };
});

const copy = {
  files: [
    { path: "SKILL.md", bytes: Buffer.from("skill"), executable: false },
    { path: "bin/run", bytes: Buffer.from("tool"), executable: true },
  ],
  descriptorDigest: sha256Digest(
    JSON.stringify([
      ["SKILL.md", sha256Digest("skill"), 5, false],
      ["bin/run", sha256Digest("tool"), 4, true],
    ]),
  ),
};
const sampleArchive = (() => {
  const encoded = encodeSkillTreeArchive([
    { kind: "directory", path: "", mode: 0o750 },
    { kind: "file", path: "SKILL.md", mode: 0o640, bytes: new TextEncoder().encode("skill") },
    { kind: "directory", path: "bin", mode: 0o755 },
    { kind: "file", path: "bin/run", mode: 0o755, bytes: new TextEncoder().encode("tool") },
    { kind: "directory", path: "empty", mode: 0o700 },
  ]);
  if (!encoded.ok) throw new Error(`Failed to build sample archive: ${encoded.detail}`);
  return encoded.archive;
})();
const stage = `.t3-skill-stage-${opId}`;
const quarantine = `.t3-skill-quarantine-${opId}`;
const swap = `.t3-skill-swap-${opId}`;
type Fixture = Effect.Success<ReturnType<typeof fixture>>;
type TreeService = Tree.SkillMutationTree["Service"];
type Failure = Effect.Error<ReturnType<TreeService["placeLink"]>>;
const onTree = <A>(f: (tree: TreeService) => Effect.Effect<A, Failure>) =>
  Effect.flatMap(Tree.SkillMutationTree, f);
const makeTree = (fx: Fixture, location = fx.location) => {
  NodeFS.mkdirSync(location);
  NodeFS.writeFileSync(fx.path.join(location, "SKILL.md"), "skill");
};
const assertTree = (fx: Fixture, location: string) => {
  expect(NodeFS.readFileSync(fx.path.join(location, "SKILL.md"), "utf8")).toBe("skill");
};

const linkImage = Effect.fn("SkillMutationTree.testLinkImage")(function* (proof: ProvedTarget) {
  const image = yield* onTree((tree) => tree.observe(proof));
  if (image.kind !== "link") throw new Error("Expected a link in the fixture");
  return image;
});

const treeImage = Effect.fn("SkillMutationTree.testTreeImage")(function* (proof: ProvedTarget) {
  const image = yield* onTree((tree) => tree.observe(proof));
  if (image.kind !== "tree") throw new Error("Expected a tree in the fixture");
  return image;
});

const parkCheckout = Effect.fn("SkillMutationTree.testParkCheckout")(function* (
  parents?: Parameters<typeof fixture>[0],
) {
  const fx = yield* fixture(parents);
  const readParkIdentity = yield* parkIdentityReader;
  return {
    ...fx,
    readIdentity: readParkIdentity,
    directory: (path: string) => ({ path, identity: readParkIdentity(path) }),
  };
});

const parkParentProof = (fx: Fixture): ProvedParkParent => {
  const off = fx.path.join(fx.agents, "skills-off");
  return {
    boundary: fx.directory(fx.root),
    parkedRoot: ".agents/skills-off",
    parkedParents: [
      NodeFS.existsSync(fx.agents) ? fx.directory(fx.agents) : null,
      NodeFS.existsSync(off) ? fx.directory(off) : null,
    ],
    observedAt: "parent",
    targetIdentity: SkillOperationTargetIdentity.make("park-parent"),
  };
};

const parkFixture = Effect.fn("SkillMutationTree.testPark")(function* () {
  const fx = yield* parkCheckout();
  makeTree(fx);
  NodeFS.renameSync(fx.path.join(fx.location, "SKILL.md"), fx.path.join(fx.location, "Skill.Md"));
  NodeFS.mkdirSync(fx.path.join(fx.location, "examples"));
  NodeFS.writeFileSync(fx.path.join(fx.location, "examples/example.txt"), "preserve");
  const expected = yield* treeImage(fx.proof()).pipe(Effect.provide(Tree.layer));
  const originalParent = fx.path.join(fx.root, ".config/opencode/skills");
  const parkedParent = fx.path.join(fx.root, ".agents/skills-off");
  const original = fx.path.join(originalParent, fx.leaf);
  const parked = fx.path.join(parkedParent, fx.leaf);
  NodeFS.mkdirSync(originalParent, { recursive: true });
  NodeFS.mkdirSync(parkedParent);
  NodeFS.renameSync(fx.location, original);
  const endpoints: ProvedParkEndpoints = {
    ...parkParentProof(fx),
    originalRoot: ".config/opencode/skills",
    destination: { kind: "environment" },
    leaf: fx.leaf,
    scope: "environment",
    locatorSeal: "test",
    originalParents: [".config", ".config/opencode", ".config/opencode/skills"].map((relative) =>
      fx.directory(fx.path.join(fx.root, relative)),
    ),
  };
  const move: ParkTreeMove = {
    ...endpoints,
    direction: "park",
    observedAt: "move",
    sourceIdentity: expected.identity,
    sourceDefinition: {
      name: "Skill.Md",
      identity: fx.directory(fx.path.join(original, "Skill.Md")).identity,
    },
  };
  return { fx, expected, endpoints, move, original, parked, originalParent, parkedParent };
});

const actions = [
  "setup",
  "place",
  "replace",
  "remove",
  "observe",
  "capture",
  "publish",
  "publish-archive",
  "quarantine",
  "restore",
  "discard",
  "leftovers",
] as const;
type Action = (typeof actions)[number];
const scenario = Effect.fn("SkillMutationTree.testScenario")(function* (action: Action) {
  const fx = yield* fixture(action === "setup" ? "partial" : "present");
  const invoke = (f: (tree: TreeService) => Effect.Effect<unknown, Failure>) => ({
    fx,
    run: onTree(f),
  });
  switch (action) {
    case "setup": {
      const proof = fx.setupProof();
      return invoke((tree) => tree.createSetupParent(proof, [proof.parents[0]!.identity, null]));
    }
    case "place": {
      const proof = fx.proof();
      return invoke((tree) => tree.placeLink(proof, absent, fx.materialized));
    }
    case "replace":
    case "remove": {
      NodeFS.symlinkSync(fx.materialized, fx.location);
      const proof = fx.proof();
      const link = yield* linkImage(proof);
      return action === "replace"
        ? invoke((tree) => tree.replaceLink(proof, link, fx.successor, opId))
        : invoke((tree) => tree.removeLink(proof, link));
    }
    case "observe":
    case "capture":
    case "quarantine": {
      makeTree(fx);
      const proof = fx.proof();
      const image = yield* treeImage(proof);
      if (action === "observe") {
        return invoke((tree) => tree.observe(proof));
      }
      if (action === "capture") {
        return invoke((tree) => tree.captureTree(proof, { expected: image }));
      }
      return invoke((tree) => tree.quarantine(proof, image, opId));
    }
    case "publish": {
      const proof = fx.proof();
      return invoke((tree) => tree.publishCopy(proof, absent, opId, copy));
    }
    case "publish-archive": {
      const proof = fx.proof();
      return invoke((tree) => tree.publishArchive(proof, absent, opId, sampleArchive.bytes));
    }
    case "restore":
    case "discard": {
      makeTree(fx);
      const before = fx.proof();
      const image = yield* treeImage(before);
      yield* onTree((tree) => tree.quarantine(before, image, opId));
      const proof = fx.proof();
      return action === "restore"
        ? invoke((tree) => tree.restore(proof, absent, opId, image))
        : invoke((tree) => tree.discard(proof, image, opId));
    }
    case "leftovers": {
      NodeFS.mkdirSync(fx.path.join(fx.root, stage));
      NodeFS.mkdirSync(fx.path.join(fx.root, quarantine));
      NodeFS.mkdirSync(fx.path.join(fx.root, ".t3-skill-stage-invalid"));
      NodeFS.symlinkSync(fx.materialized, fx.path.join(fx.parent, swap));
      const proof = fx.proof();
      return invoke((tree) => tree.listLeftovers(proof));
    }
  }
});

function diskImage(pathname: string): unknown {
  const stat = NodeFS.lstatSync(pathname, { throwIfNoEntry: false });
  if (stat === undefined) return null;
  if (stat.isSymbolicLink()) return ["link", NodeFS.readlinkSync(pathname)];
  if (stat.isFile()) return ["file", stat.mode, NodeFS.readFileSync(pathname, "utf8")];
  return [
    "directory",
    stat.mode,
    NodeFS.readdirSync(pathname)
      .sort()
      .map((name) => [name, diskImage(`${pathname}/${name}`)]),
  ];
}

function checkHeldAction(action: Action, fx: Fixture, result: unknown) {
  const leaf = fx.path.join(fx.heldParent, fx.leaf);
  const slot = fx.path.join(fx.root, quarantine);
  switch (action) {
    case "setup":
      expect(NodeFS.lstatSync(fx.heldParent).isDirectory()).toBe(true);
      break;
    case "place":
    case "replace":
      expect(NodeFS.readlinkSync(leaf)).toBe(action === "place" ? fx.materialized : fx.successor);
      expect(NodeFS.readdirSync(fx.heldParent)).toEqual([fx.leaf]);
      break;
    case "remove":
      expect(diskImage(leaf)).toBeNull();
      break;
    case "observe":
      expect(result).toMatchObject({
        kind: "tree",
        entries: [
          { path: "", kind: "directory" },
          { path: "SKILL.md", kind: "file" },
        ],
      });
      assertTree(fx, leaf);
      break;
    case "capture":
      expect(result).toMatchObject({
        kind: "captured",
        image: {
          kind: "tree",
          entries: [
            { path: "", kind: "directory" },
            { path: "SKILL.md", kind: "file" },
          ],
        },
        archive: {
          version: 1,
          entryCount: 2,
          fileCount: 1,
          directoryCount: 1,
        },
      });
      assertTree(fx, leaf);
      break;
    case "publish":
      expect(NodeFS.lstatSync(fx.path.join(leaf, "bin/run")).mode & 0o100).toBe(0o100);
      expect(diskImage(fx.path.join(fx.root, stage))).toBeNull();
      assertTree(fx, leaf);
      break;
    case "publish-archive":
      expect(NodeFS.lstatSync(leaf).mode & 0o777).toBe(0o750);
      expect(NodeFS.lstatSync(fx.path.join(leaf, "SKILL.md")).mode & 0o777).toBe(0o640);
      expect(NodeFS.lstatSync(fx.path.join(leaf, "bin/run")).mode & 0o777).toBe(0o755);
      expect(NodeFS.lstatSync(fx.path.join(leaf, "empty")).isDirectory()).toBe(true);
      expect(NodeFS.lstatSync(fx.path.join(leaf, "empty")).mode & 0o777).toBe(0o700);
      expect(diskImage(fx.path.join(fx.root, stage))).toBeNull();
      assertTree(fx, leaf);
      break;
    case "quarantine":
      expect(diskImage(leaf)).toBeNull();
      assertTree(fx, slot);
      break;
    case "restore":
      assertTree(fx, leaf);
      expect(diskImage(slot)).toBeNull();
      break;
    case "discard":
      expect(diskImage(leaf)).toBeNull();
      expect(diskImage(slot)).toBeNull();
      break;
    case "leftovers":
      expect(result).toEqual([
        { kind: "quarantine", operationId: opId },
        { kind: "stage", operationId: opId },
        { kind: "swap", operationId: opId },
      ]);
      break;
  }
}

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

const isPosix = Effect.map(
  HostProcess.Platform,
  (platform) => platform === "darwin" || platform === "linux",
);

function countDescriptors(call: Call, result: CallResult, descriptors: Set<number>) {
  if (result.value < 0) return;
  if (call.funcName === "openat" || call.funcName === "__openat") {
    expect(descriptors.has(result.value)).toBe(false);
    descriptors.add(result.value);
  } else if (call.funcName === "close") {
    expect(descriptors.delete(Number(call.paramsValue[0]))).toBe(true);
  }
}

const diskFingerprint = (fx: Fixture) =>
  JSON.stringify(diskImage(fx.root)).replaceAll(fx.temp, "<fixture>");
const injectedIo = { value: -1, errnoCode: 5, errnoMessage: "I/O error" };

function directoryReadTarget(call: Call): { cursor: number; buffer: Buffer } | null {
  if (call.funcName === "__getdirentries64") {
    return { cursor: Number(call.paramsValue[0]), buffer: call.paramsValue[1] as Buffer };
  }
  if (
    call.funcName === "syscall" &&
    (Number(call.paramsValue[0]) === 217 || Number(call.paramsValue[0]) === 61)
  ) {
    return { cursor: Number(call.paramsValue[1]), buffer: call.paramsValue[2] as Buffer };
  }
  return null;
}

// Count and fault only the first directory read per opened directory cursor so fault indices do
// not shift when the kernel splits directory entries across extra getdents64/getdirentries64 calls.
function createDirectoryReadTracker() {
  const seenDirectoryReads = new Set<number>();
  return {
    isContinuationRead(call: Call): boolean {
      const dirRead = directoryReadTarget(call);
      if (dirRead === null) return false;
      if (seenDirectoryReads.has(dirRead.cursor)) return true;
      seenDirectoryReads.add(dirRead.cursor);
      return false;
    },
    onClose(call: Call) {
      if (call.funcName === "close") {
        seenDirectoryReads.delete(Number(call.paramsValue[0]));
      }
    },
  };
}

// Simulate a kernel returning a short directory-read batch (as Linux ext4 getdents64 occasionally
// does) so names() must issue an extra read on the same directory cursor before reaching EOF.
function invokeWithShortDirectoryBatch(
  call: Call,
  invoke: () => CallResult,
  pendingRemainder: Map<number, Buffer>,
): CallResult {
  if (call.funcName === "close") {
    pendingRemainder.delete(Number(call.paramsValue[0]));
    return invoke();
  }
  const dirRead = directoryReadTarget(call);
  if (dirRead === null) return invoke();
  const saved = pendingRemainder.get(dirRead.cursor);
  if (saved !== undefined) {
    pendingRemainder.delete(dirRead.cursor);
    saved.copy(dirRead.buffer);
    return { value: saved.length, errnoCode: 0, errnoMessage: "" };
  }
  const result = invoke();
  if (result.value > 0) {
    const firstRecordLength = dirRead.buffer.readUInt16LE(16);
    if (firstRecordLength > 0 && firstRecordLength < result.value) {
      pendingRemainder.set(
        dirRead.cursor,
        Buffer.from(dirRead.buffer.subarray(firstRecordLength, result.value)),
      );
      return { ...result, value: firstRecordLength };
    }
  }
  return result;
}

it.layer(NodeServices.layer)("SkillMutationTree", (it) => {
  it.effect("constructs the service with an unavailable native addon", () =>
    Effect.gen(function* () {
      let loads = 0;
      const missing: typeof openSkillTreeNative = (platform, architecture) =>
        openSkillTreeNative(platform, architecture, () => {
          loads++;
          throw new Error("missing addon");
        });
      yield* Tree.SkillMutationTree.pipe(
        Effect.provide(Tree.layer),
        Effect.provideService(Tree.LoadSkillTreeNative, missing),
      );
      expect(loads).toBe(0);
    }),
  );

  it.effect("creates one Setup parent per durable step", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      if (platform !== "darwin" && platform !== "linux") return;
      const fx = yield* fixture("missing");
      const tree = yield* Tree.SkillMutationTree;
      const first = fx.setupProof();
      const image = yield* tree.createSetupParent(first, [null, null]);
      expect(image).toEqual([fx.setupProof().parents[0]?.identity, null]);
      expect(yield* fx.fs.exists(fx.parent)).toBe(false);
      const second = fx.setupProof();
      const ready = yield* tree.createSetupParent(second, image);
      expect(ready).toEqual(
        second.parents.map((dir, index) =>
          index === 0 ? dir?.identity : fx.setupProof().parents[1]?.identity,
        ),
      );
      expect(yield* fx.fs.exists(fx.parent)).toBe(true);
    }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect(
    "creates only the next missing Park parent from its exact preimage with checkout modes",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* parkCheckout("missing");
        const first = parkParentProof(fx);
        const create = (proof: ProvedParkParent, expected: Tree.ParkParentImage) =>
          onTree((tree) => tree.createParkParent(proof, expected)).pipe(
            Effect.provide(Tree.layer),
            Effect.provideService(Tree.SkillCopyMask, 0o027),
          );
        const agents = yield* create(first, [null, null]);
        expect(agents).toEqual([fx.directory(fx.agents).identity, null]);
        expect(NodeFS.readdirSync(fx.agents)).toEqual([]);
        expect((yield* Effect.flip(create(first, [null, null]))).reason).toBe("conflict");
        const second = parkParentProof(fx);
        expect((yield* Effect.flip(create(second, [null, null]))).reason).toBe("conflict");
        const heldParent = fx.readIdentity(fx.agents);
        if (heldParent.birthtimeNs !== undefined) {
          const other = { ...heldParent, birthtimeNs: heldParent.birthtimeNs + 1n };
          for (const recorded of [heldParent, withoutParkBirthTime(heldParent)]) {
            const proof = {
              ...second,
              parkedParents: [{ path: fx.agents, identity: recorded }, null] as const,
            };
            expect((yield* Effect.flip(create(proof, [other, null]))).reason).toBe("conflict");
            expect(NodeFS.readdirSync(fx.agents)).toEqual([]);
          }
        }
        const complete = yield* create(second, [withoutParkBirthTime(heldParent), null]);
        expect(complete).toEqual([
          agents[0],
          fx.directory(fx.path.join(fx.agents, "skills-off")).identity,
        ]);
        expect(NodeFS.readdirSync(fx.agents)).toEqual(["skills-off"]);
        for (const dir of [fx.agents, fx.path.join(fx.agents, "skills-off")]) {
          expect(NodeFS.statSync(dir).mode & 0o777).toBe(0o750);
        }
        expect((yield* Effect.flip(create(parkParentProof(fx), complete))).reason).toBe("conflict");
      }),
  );

  it.effect(
    "moves the same skill directory, definition, contents and modes in both directions",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const { fx, expected, move, original, parked } = yield* parkFixture();
        const before = diskImage(original);
        const tree = yield* Tree.SkillMutationTree;
        for (const direction of ["park", "restore"] as const) {
          const [from, to] = direction === "park" ? [original, parked] : [parked, original];
          const image = yield* tree.moveParkTree({ ...move, direction }, expected);
          expect(image.digest).toBe(expected.digest);
          expect(image.identity).toEqual(expected.identity);
          expect(fx.directory(fx.path.join(to, "Skill.Md")).identity).toEqual(
            move.sourceDefinition.identity,
          );
          expect(diskImage(to)).toEqual(before);
          expect(diskImage(from)).toBeNull();
        }
      }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect.each([
    "",
    ".config",
    ".config/opencode",
    ".config/opencode/skills",
    ".agents",
    ".agents/skills-off",
  ])("keeps the Park operation in held directories when %s is replaced", (relative) =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const { fx, expected, move, original, parked } = yield* parkFixture();
      const component = fx.path.join(fx.root, relative);
      const held = fx.path.join(fx.temp, "held-component");
      const saved = (name: string) =>
        name.startsWith(component + "/")
          ? fx.path.join(held, fx.path.relative(component, name))
          : name;
      const relocated = Effect.sync(() => {
        NodeFS.renameSync(component, held);
        NodeFS.mkdirSync(component);
        NodeFS.writeFileSync(fx.path.join(component, "sentinel"), "keep");
      });
      const image = yield* onTree((tree) => tree.moveParkTree(move, expected)).pipe(
        Effect.provide(Tree.layer),
        Effect.provideService(Tree.BeforeSkillTreeAction, relocated),
      );
      expect(image.identity).toEqual(expected.identity);
      expect(fx.directory(saved(parked)).identity).toEqual(expected.identity);
      expect(NodeFS.existsSync(saved(original))).toBe(false);
      expect(NodeFS.readdirSync(component)).toEqual(["sentinel"]);
    }),
  );

  it.effect.each([
    "source parent",
    "destination parent",
    "definition",
    "extra definition",
    "variant",
    "occupied",
    "nested",
    "foreign digest",
  ] as const)("refuses a changed Park %s before rename", (change) =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const { fx, expected, move, original, parked, originalParent, parkedParent } =
        yield* parkFixture();
      const before = fx.directory(original).identity;
      let source = original;
      let current = expected;
      if (change === "source parent" || change === "destination parent") {
        const parent = change === "source parent" ? originalParent : parkedParent;
        NodeFS.renameSync(parent, parent + "-saved");
        NodeFS.mkdirSync(parent);
        if (change === "source parent") source = fx.path.join(parent + "-saved", fx.leaf);
      } else if (change === "definition") {
        const file = fx.path.join(original, "Skill.Md");
        NodeFS.writeFileSync(file + ".new", "skill");
        NodeFS.renameSync(file + ".new", file);
      } else if (change === "extra definition") {
        if (NodeFS.existsSync(fx.path.join(original, "SKILL.md"))) return;
        NodeFS.writeFileSync(fx.path.join(original, "SKILL.md"), "other");
      } else if (change === "variant" || change === "occupied") {
        NodeFS.mkdirSync(
          change === "variant" ? fx.path.join(parkedParent, fx.leaf.toUpperCase()) : parked,
        );
      } else if (change === "nested") {
        NodeFS.mkdirSync(fx.path.join(original, "examples/.git"));
      } else {
        current = { ...expected, digest: sha256Digest("different") };
      }
      if (change === "definition" || change === "extra definition") {
        const observed = yield* onTree((tree) => tree.observeParkEndpoints(move));
        if (observed.original.kind !== "tree") throw new Error("Expected the current skill tree");
        current = observed.original;
      }
      const originalBefore = diskImage(source);
      const destinationBefore = diskImage(parkedParent);
      const error = yield* Effect.flip(onTree((tree) => tree.moveParkTree(move, current)));
      expect(error.reason).toBe("conflict");
      expect(fx.directory(source).identity).toEqual(before);
      expect(diskImage(source)).toEqual(originalBefore);
      expect(diskImage(parkedParent)).toEqual(destinationBefore);
    }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect.each([".agents", "skills-off"] as const)(
    "creates %s relative to its held Park parent",
    (name) =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* parkCheckout(name === ".agents" ? "missing" : "partial");
        const proof = parkParentProof(fx);
        const parent = name === ".agents" ? fx.root : fx.agents;
        const held = fx.path.join(fx.temp, "held-mkdir-parent");
        const created = yield* onTree((tree) =>
          tree.createParkParent(proof, [proof.parkedParents[0]?.identity ?? null, null]),
        ).pipe(
          Effect.provide(Tree.layer),
          Effect.provideService(
            Tree.BeforeSkillTreeAction,
            Effect.sync(() => {
              NodeFS.renameSync(parent, held);
              NodeFS.mkdirSync(parent);
            }),
          ),
        );
        expect(fx.directory(fx.path.join(held, name)).identity).toEqual(
          created[name === ".agents" ? 0 : 1],
        );
        expect(NodeFS.readdirSync(parent)).toEqual([]);
      }),
  );

  it.effect("checks Park destination spelling after the final definition check", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const { fx, expected, move, original, parkedParent } = yield* parkFixture();
      const sibling = fx.path.join(parkedParent, fx.leaf.toUpperCase());
      let heldSkill: number | undefined;
      let definitions = 0;
      let renames = 0;
      const load: typeof openSkillTreeNative = (platform, architecture) => {
        const library = openSkillTreeNative(platform, architecture);
        const { native } = library;
        return {
          ...library,
          native: {
            ...native,
            openDirectory(parent, name) {
              const fd = native.openDirectory(parent, name);
              if (name === fx.leaf) heldSkill ??= fd;
              return fd;
            },
            names(fd, options) {
              if (fd === heldSkill && ++definitions === 2) NodeFS.mkdirSync(sibling);
              return native.names(fd, options);
            },
            rename(...args) {
              renames++;
              native.rename(...args);
            },
          },
        };
      };
      const failure = yield* Effect.flip(
        onTree((tree) => tree.moveParkTree(move, expected)).pipe(
          Effect.provide(Tree.layer),
          Effect.provideService(Tree.LoadSkillTreeNative, load),
        ),
      );
      expect(failure.reason).toBe("conflict");
      expect(renames).toBe(0);
      expect(fx.directory(original).identity).toEqual(expected.identity);
      expect(NodeFS.readdirSync(sibling)).toEqual([]);
    }),
  );

  it.effect.each(
    (["park", "restore"] as const).flatMap((direction) =>
      (
        [
          "move preimage",
          "held source",
          "source tree",
          "definition",
          "definition in tree",
          "final definition",
          "final source",
          "destination tree",
        ] as const
      ).map((cut) => ({ direction, cut })),
    ),
  )("checks the $direction birth time at the $cut comparison", ({ direction, cut }) =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const { fx, move, expected, original, parked } = yield* parkFixture();
      if (direction === "restore") NodeFS.renameSync(original, parked);
      const from = direction === "park" ? original : parked;
      const to = direction === "park" ? parked : original;
      const leaf = move.sourceIdentity;
      const definition = fx.readIdentity(fx.path.join(from, move.sourceDefinition.name));
      const checkingDefinition = cut.includes("definition");
      const reviewed = checkingDefinition ? definition : expected.identity;
      const otherBirth = (reviewed.birthtimeNs ?? 0n) + 1n;
      let heldSkill: number | undefined;
      let definitionChecks = 0;
      let renamed = false;
      const load: typeof openSkillTreeNative = (platform, architecture) => {
        const lib = openSkillTreeNative(platform, architecture);
        const { native } = lib;
        const measured = alterParkStats(native, (stat, fd, name) => {
          if (
            stat.ino === definition.ino &&
            fd === heldSkill &&
            name === move.sourceDefinition.name
          )
            definitionChecks++;
          if (stat.dev !== reviewed.dev || stat.ino !== reviewed.ino) return stat;
          const replaced =
            (cut === "held source" && fd === heldSkill && name === undefined) ||
            (cut === "source tree" && name === fx.leaf && definitionChecks === 1) ||
            (cut === "definition" && fd === heldSkill && definitionChecks === 1) ||
            (cut === "definition in tree" && fd !== heldSkill) ||
            (cut === "final definition" && fd === heldSkill && definitionChecks === 2) ||
            (cut === "final source" && !renamed && name === fx.leaf && definitionChecks === 2) ||
            (cut === "destination tree" && renamed);
          return replaced ? { ...stat, birthtimeNs: otherBirth } : stat;
        });
        return {
          ...lib,
          native: {
            ...measured,
            openDirectory(parent, name) {
              const fd = native.openDirectory(parent, name);
              if (name === fx.leaf) heldSkill ??= fd;
              return fd;
            },
            rename(...args) {
              native.rename(...args);
              renamed = true;
            },
          },
        };
      };
      const result = yield* Effect.result(
        onTree((tree) =>
          tree.moveParkTree(
            {
              ...move,
              direction,
              sourceIdentity: cut === "move preimage" ? { ...leaf, birthtimeNs: otherBirth } : leaf,
              sourceDefinition: {
                ...move.sourceDefinition,
                identity:
                  cut === "final definition" || cut === "definition in tree"
                    ? withoutParkBirthTime(definition)
                    : definition,
              },
            },
            {
              ...expected,
              identity:
                cut === "final source" || cut === "destination tree"
                  ? withoutParkBirthTime(expected.identity)
                  : expected.identity,
            },
          ),
        ).pipe(Effect.provide(Tree.layer), Effect.provideService(Tree.LoadSkillTreeNative, load)),
      );
      // When the filesystem provides no birth time, the recorded device and inode still match.
      if (reviewed.birthtimeNs === undefined) {
        expect(result._tag).toBe("Success");
      } else {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            reason: cut === "destination tree" ? "repair-required" : "conflict",
          },
        });
      }
      expect(renamed).toBe(reviewed.birthtimeNs === undefined || cut === "destination tree");
      expect(fx.readIdentity(renamed ? to : from)).toEqual(expected.identity);
      expect(NodeFS.existsSync(renamed ? from : to)).toBe(false);
    }),
  );

  it.effect.each(["park", "restore"] as const)(
    "compares both observations of a shared .agents parent during %s with a legacy proof",
    (direction) =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const { fx, move, expected, original, parked } = yield* parkFixture();
        const from = direction === "park" ? fx.location : parked;
        const to = direction === "park" ? parked : fx.location;
        NodeFS.renameSync(original, from);
        const agents = fx.directory(fx.agents);
        const legacy = { ...agents, identity: withoutParkBirthTime(agents.identity) };
        let observations = 0;
        const load: typeof openSkillTreeNative = (platform, arch) => {
          const lib = openSkillTreeNative(platform, arch);
          return {
            ...lib,
            native: alterParkStats(lib.native, (stat, _fd, name) => {
              if (name === ".agents") observations++;
              return observations === 2 &&
                stat.dev === agents.identity.dev &&
                stat.ino === agents.identity.ino
                ? { ...stat, birthtimeNs: (agents.identity.birthtimeNs ?? 0n) + 1n }
                : stat;
            }),
          };
        };
        const result = yield* Effect.result(
          onTree((tree) =>
            tree.moveParkTree(
              {
                ...move,
                direction,
                originalRoot: ".agents/skills",
                originalParents: [legacy, fx.directory(fx.parent)],
                parkedParents: [legacy, move.parkedParents[1]],
              },
              expected,
            ),
          ).pipe(Effect.provide(Tree.layer), Effect.provideService(Tree.LoadSkillTreeNative, load)),
        );
        expect(observations).toBe(2);
        const known = agents.identity.birthtimeNs !== undefined;
        if (known)
          expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "conflict" } });
        else expect(result._tag).toBe("Success");
        expect(NodeFS.existsSync(from)).toBe(known);
        expect(NodeFS.existsSync(to)).toBe(!known);
      }),
  );

  it.effect.each(
    (["original", "parked"] as const).flatMap((endpoint) =>
      (["closing", "held to tree", "tree to closing"] as const).map((cut) => ({ endpoint, cut })),
    ),
  )(
    "detects a reused $endpoint inode at the $cut endpoint observation when birth time is available",
    ({ endpoint, cut }) =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const { fx, move, expected, original, parked, originalParent, parkedParent } =
          yield* parkFixture();
        if (endpoint === "parked") NodeFS.renameSync(original, parked);
        const parent = fx.readIdentity(endpoint === "original" ? originalParent : parkedParent);
        let listings = 0;
        let leafStats = 0;
        const load: typeof openSkillTreeNative = (platform, arch) => {
          const lib = openSkillTreeNative(platform, arch);
          const native = alterParkStats(lib.native, (stat, _fd, name) => {
            if (stat.dev !== expected.identity.dev || stat.ino !== expected.identity.ino)
              return stat;
            if (name === fx.leaf) leafStats++;
            if (cut !== "closing" && name === fx.leaf && leafStats === 1)
              return withoutParkBirthTime(stat);
            return (cut === "held to tree" ? leafStats > 1 : name === fx.leaf && listings === 2)
              ? { ...stat, birthtimeNs: (stat.birthtimeNs ?? 0n) + 1n }
              : stat;
          });
          return {
            ...lib,
            native: {
              ...native,
              names(fd, options) {
                if (native.stat(fd).ino === parent.ino) listings++;
                return native.names(fd, options);
              },
            },
          };
        };
        const result = yield* Effect.result(
          onTree((tree) => tree.observeParkEndpoints(move)).pipe(
            Effect.provide(Tree.layer),
            Effect.provideService(Tree.LoadSkillTreeNative, load),
          ),
        );
        if (expected.identity.birthtimeNs === undefined) expect(result._tag).toBe("Success");
        else expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "conflict" } });
        expect(listings).toBe(
          cut === "held to tree" && expected.identity.birthtimeNs !== undefined ? 1 : 2,
        );
      }),
  );

  it.effect.each(["skills-off", "Skill.Md"])(
    "refuses a cross-device Park entry %s before any member read or rename",
    (mounted) =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const { fx, expected, move, original, parked } = yield* parkFixture();
        let reads = 0;
        const load: typeof openSkillTreeNative = (platform, architecture) => {
          const lib = openSkillTreeNative(platform, architecture);
          const { native } = lib;
          return {
            ...lib,
            native: {
              ...native,
              statAt: (fd, name) => {
                const stat = native.statAt(fd, name);
                return name === mounted && stat !== null ? { ...stat, dev: stat.dev + 1n } : stat;
              },
              read: (fd, bytes) => {
                reads++;
                return native.read(fd, bytes);
              },
            },
          };
        };
        const failure = yield* Effect.flip(
          onTree((tree) => tree.moveParkTree(move, expected)).pipe(
            Effect.provide(Tree.layer),
            Effect.provideService(Tree.LoadSkillTreeNative, load),
          ),
        );
        expect(failure.reason).toBe("conflict");
        expect(failure.cause?.reason).toBe("cross-device");
        expect(reads).toBe(0);
        expect(fx.directory(original).identity).toEqual(expected.identity);
        expect(NodeFS.existsSync(parked)).toBe(false);
      }),
  );

  it.effect.each(["EXDEV", "ENOSYS", "EEXIST", "post-rename sync"] as const)(
    "preserves the filesystem image at a Park %s cut",
    (cut) =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const { fx, expected, move, original, parked } = yield* parkFixture();
        let calls = 0;
        const probe = nativeProbe((call, invoke) => {
          if (call.funcName === "renameatx_np" || call.funcName === "renameat2") {
            calls++;
            expect(call.paramsValue[4]).toBe(call.funcName === "renameatx_np" ? 4 : 1);
            if (cut === "EEXIST") NodeFS.mkdirSync(parked);
            if (cut === "EXDEV" || cut === "ENOSYS")
              return { value: -1, errnoCode: NodeOS.constants.errno[cut], errnoMessage: cut };
          }
          if (calls > 0 && cut === "post-rename sync" && call.funcName === "fsync")
            return injectedIo;
          return invoke();
        });
        const error = yield* Effect.flip(
          onTree((tree) => tree.moveParkTree(move, expected)).pipe(
            Effect.provide(Tree.layer),
            Effect.provideService(Tree.LoadSkillTreeNative, probe),
          ),
        );
        expect(calls).toBe(1);
        expect(error.reason).toBe(
          cut === "post-rename sync"
            ? "repair-required"
            : cut === "ENOSYS"
              ? "unsupported"
              : "conflict",
        );
        if (cut === "post-rename sync") {
          expect(NodeFS.existsSync(original)).toBe(false);
          expect(fx.directory(parked).identity).toEqual(expected.identity);
        } else {
          expect(fx.directory(original).identity).toEqual(expected.identity);
          if (cut === "EEXIST") expect(NodeFS.readdirSync(parked)).toEqual([]);
          else expect(NodeFS.existsSync(parked)).toBe(false);
        }
      }),
  );

  it.effect("observes each Park parent ordinal and refuses linked or nested parents", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* parkCheckout("missing");
      const proof = parkParentProof(fx);
      const tree = yield* Tree.SkillMutationTree;
      const observe = tree.observeParkParent(proof);
      expect(yield* observe).toEqual([null, null]);
      NodeFS.mkdirSync(fx.agents);
      expect(yield* observe).toEqual([fx.directory(fx.agents).identity, null]);
      const off = fx.path.join(fx.agents, "skills-off");
      NodeFS.symlinkSync(fx.decoyParent, off);
      expect((yield* Effect.flip(observe)).reason).toBe("conflict");
      NodeFS.unlinkSync(off);
      NodeFS.mkdirSync(off);
      expect(yield* observe).toEqual([
        fx.directory(fx.agents).identity,
        fx.directory(off).identity,
      ]);
      NodeFS.mkdirSync(fx.path.join(off, ".git"));
      expect((yield* Effect.flip(observe)).reason).toBe("conflict");
    }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect(
    "observes both Park endpoints, including foreign entries and a missing legacy root",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const { fx, expected, endpoints, move, original, parked, originalParent } =
          yield* parkFixture();
        const tree = yield* Tree.SkillMutationTree;
        const observe = tree.observeParkEndpoints(endpoints);
        expect(yield* observe).toMatchObject({
          original: { digest: expected.digest },
          parked: absent,
        });
        yield* tree.moveParkTree(move, expected);
        expect(yield* observe).toMatchObject({
          original: absent,
          parked: { digest: expected.digest, identity: expected.identity },
        });
        NodeFS.symlinkSync(fx.decoyParent, original);
        expect((yield* observe).original).toEqual({
          kind: "link",
          target: fx.decoyParent,
          identity: fx.directory(original).identity,
        });
        NodeFS.unlinkSync(original);
        NodeFS.renameSync(originalParent, originalParent + "-moved");
        expect((yield* Effect.flip(observe)).reason).toBe("conflict");
        const missing = {
          ...endpoints,
          originalParents: [...endpoints.originalParents.slice(0, -1), null],
        };
        expect((yield* tree.observeParkEndpoints(missing)).original).toEqual(absent);
        NodeFS.renameSync(parked, parked + "-moved");
        NodeFS.writeFileSync(parked, "foreign");
        expect((yield* tree.observeParkEndpoints(missing)).parked).toEqual({
          kind: "file",
          identity: fx.directory(parked).identity,
        });
        NodeFS.renameSync(parked, parked + "-saved");
        NodeFS.mkdirSync(fx.path.join(fx.path.dirname(parked), fx.leaf.toUpperCase()));
        expect((yield* Effect.flip(tree.observeParkEndpoints(missing))).reason).toBe("conflict");
      }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect.each(actions)(
    "%s stays with the held directories and ignores a replacement path",
    (action) =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const { fx, run } = yield* scenario(action).pipe(Effect.provide(Tree.layer));
        const decoy = diskImage(fx.decoy);
        const result = yield* run.pipe(
          Effect.provide(Tree.layer),
          Effect.provideService(Tree.BeforeSkillTreeAction, Effect.sync(fx.swap)),
        );
        checkHeldAction(action, fx, result);
        expect(diskImage(fx.decoy)).toEqual(decoy);
      }),
  );

  it.effect.each(actions)("%s refuses a replacement path before acquiring the parent", (action) =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const { fx, run } = yield* scenario(action).pipe(Effect.provide(Tree.layer));
      fx.swap();
      const before = diskImage(fx.root);
      const decoy = diskImage(fx.decoy);
      if (action === "discard") {
        const image = yield* run.pipe(Effect.provide(Tree.layer));
        checkHeldAction(action, fx, image);
        expect(diskImage(fx.decoy)).toEqual(decoy);
        return;
      }
      const error = yield* Effect.flip(run.pipe(Effect.provide(Tree.layer), Effect.asVoid));
      expect(error.reason).toBe("conflict");
      expect(diskImage(fx.root)).toEqual(before);
      expect(diskImage(fx.decoy)).toEqual(decoy);
    }),
  );

  it.effect(
    "rejects a replaced intermediate directory even when the final parent is unchanged",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture();
        const proof = fx.proof();
        NodeFS.renameSync(fx.agents, fx.heldAgents);
        NodeFS.mkdirSync(fx.agents);
        NodeFS.renameSync(fx.heldParent, fx.parent);
        const result = yield* Effect.flip(
          onTree((tree) => tree.placeLink(proof, absent, fx.materialized)),
        );
        expect(result.reason).toBe("conflict");
        expect(diskImage(fx.location)).toBeNull();
      }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect(
    "rechecks the repository boundary at the held parent before Setup creates a directory",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture("partial");
        const proof = fx.setupProof();
        const result = yield* Effect.flip(
          onTree((tree) => tree.createSetupParent(proof, [proof.parents[0]!.identity, null])).pipe(
            Effect.provide(Tree.layer),
            Effect.provideService(
              Tree.BeforeSkillTreeAction,
              Effect.sync(() => {
                NodeFS.writeFileSync(
                  fx.path.join(fx.agents, ".git"),
                  "owned by another repository",
                );
              }),
            ),
          ),
        );
        expect(result.reason).toBe("conflict");
        expect(diskImage(fx.parent)).toBeNull();
      }),
  );

  it.effect.each(["leaf", "swap"] as const)(
    "observes a foreign directory at the %s without descent",
    (name) =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture();
        const leaf = name === "leaf" ? fx.leaf : swap;
        const slot = name === "leaf" ? undefined : ({ kind: "swap", operationId: opId } as const);
        const location = fx.path.join(fx.parent, leaf);
        NodeFS.mkdirSync(fx.path.join(location, "deep", "deeper"), { recursive: true });
        NodeFS.writeFileSync(fx.path.join(location, "deep", "deeper", "private"), "personal");
        const opened: string[] = [];
        let listings = 0;
        const load: typeof openSkillTreeNative = (...args) => {
          const library = openSkillTreeNative(...args);
          return {
            ...library,
            native: {
              ...library.native,
              openDirectory(fd, name) {
                opened.push(name);
                return library.native.openDirectory(fd, name);
              },
              names(fd, options) {
                listings++;
                return library.native.names(fd, options);
              },
            },
          };
        };
        const observed = yield* onTree((tree) => tree.observeLink(fx.proof(), slot)).pipe(
          Effect.provide(Tree.layer),
          Effect.provideService(Tree.LoadSkillTreeNative, load),
        );
        expect(opened).not.toContain(leaf);
        expect(listings).toBe(0);
        const { dev, ino } = NodeFS.lstatSync(location, { bigint: true });
        expect(observed).toMatchObject({ kind: "directory", identity: { dev, ino } });
        expect(encodeLinkImage(observed)).toBe("other:directory");
      }),
  );

  it.effect.each(["before", "after", "invalid-name"] as const)(
    "classifies a symlink removed or invalid (%s) during readlink as other",
    (when) =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture();
        NodeFS.symlinkSync(fx.materialized, fx.location);
        const load: typeof openSkillTreeNative = (...args) => {
          const library = openSkillTreeNative(...args);
          return {
            ...library,
            native: {
              ...library.native,
              readlink(fd, name) {
                if (when === "invalid-name") {
                  throw new SkillTreeNativeError({ call: "readlink", reason: "invalid-name" });
                }
                if (when === "before") NodeFS.unlinkSync(fx.location);
                const target = library.native.readlink(fd, name);
                if (when === "after") NodeFS.unlinkSync(fx.location);
                return target;
              },
            },
          };
        };
        const observed = yield* onTree((tree) => tree.observeLink(fx.proof())).pipe(
          Effect.provide(Tree.layer),
          Effect.provideService(Tree.LoadSkillTreeNative, load),
        );
        expect(observed).toEqual({ kind: "other" });
      }),
  );

  it.effect("checks a link's reviewed literal even when the identity is unchanged", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* fixture();
      NodeFS.symlinkSync(fx.materialized, fx.location);
      const proof = fx.proof();
      const expected = { ...(yield* linkImage(proof)), target: fx.successor };
      const tree = yield* Tree.SkillMutationTree;
      expect((yield* Effect.flip(tree.removeLink(proof, expected))).reason).toBe("conflict");
      expect(
        (yield* Effect.flip(tree.replaceLink(proof, expected, fx.successor, opId))).reason,
      ).toBe("conflict");
      expect(NodeFS.readlinkSync(fx.location)).toBe(fx.materialized);
    }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect.each(["directory", "file", "other-link", "same-literal", "missing"] as const)(
    "link mutations leave a changed %s entry untouched",
    (replacement) =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture();
        NodeFS.symlinkSync(fx.materialized, fx.location);
        const proof = fx.proof();
        const link = yield* linkImage(proof);
        NodeFS.renameSync(fx.location, fx.path.join(fx.temp, "original"));
        switch (replacement) {
          case "directory":
            NodeFS.mkdirSync(fx.location);
            break;
          case "file":
            NodeFS.writeFileSync(fx.location, "person");
            break;
          case "other-link":
            NodeFS.symlinkSync(fx.successor, fx.location);
            break;
          case "same-literal":
            NodeFS.symlinkSync(fx.materialized, fx.location);
            break;
          case "missing":
            break;
        }
        const expected = diskImage(fx.root);
        const tree = yield* Tree.SkillMutationTree;
        expect((yield* Effect.flip(tree.replaceLink(proof, link, fx.successor, opId))).reason).toBe(
          "conflict",
        );
        expect((yield* Effect.flip(tree.removeLink(proof, link))).reason).toBe("conflict");
        expect(diskImage(fx.root)).toEqual(expected);
      }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect.each(["directory", "file", "link"] as const)(
    "an absent preimage does not overwrite a newly created %s",
    (replacement) =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture();
        const proof = fx.proof();
        if (replacement === "directory") NodeFS.mkdirSync(fx.location);
        else if (replacement === "file") NodeFS.writeFileSync(fx.location, "person");
        else NodeFS.symlinkSync(fx.materialized, fx.location);
        const expected = diskImage(fx.root);
        const tree = yield* Tree.SkillMutationTree;
        expect((yield* Effect.flip(tree.placeLink(proof, absent, fx.successor))).reason).toBe(
          "conflict",
        );
        expect((yield* Effect.flip(tree.publishCopy(proof, absent, opId, copy))).reason).toBe(
          "conflict",
        );
        expect(diskImage(fx.root)).toEqual(expected);
      }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect.each(["native bytes", "injected bytes"] as const)(
    "lists root slots despite an unrelated invalid filename via %s",
    (source) =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (!(yield* isPosix)) return;
        // Only Linux admits this non-UTF-8 filename on the fixture volume.
        if (source === "native bytes" && platform !== "linux") return;
        const fx = yield* fixture();
        NodeFS.mkdirSync(fx.path.join(fx.root, stage));
        const invalid = Buffer.concat([Buffer.from(fx.root + "/"), Buffer.from([255])]);
        if (source === "native bytes") NodeFS.writeFileSync(invalid, "");
        else NodeFS.writeFileSync(fx.path.join(fx.root, "unique-unrelated"), "");
        const load = nativeProbe((call, invoke) => {
          const result = invoke();
          if (
            source === "injected bytes" &&
            (call.funcName === "__getdirentries64" || call.funcName === "syscall")
          ) {
            const bytes = call.paramsValue[platform === "darwin" ? 1 : 2];
            if (Buffer.isBuffer(bytes)) {
              const offset = bytes.subarray(0, result.value).indexOf("unique-unrelated");
              if (offset >= 0) bytes[offset] = 255;
            }
          }
          return result;
        });
        try {
          const slots = yield* onTree((tree) => tree.listLeftovers(fx.setupProof())).pipe(
            Effect.provide(Tree.layer),
            Effect.provideService(Tree.LoadSkillTreeNative, load),
          );
          expect(slots).toEqual([{ kind: "stage", operationId: opId }]);
        } finally {
          if (source === "native bytes") NodeFS.unlinkSync(invalid);
        }
      }),
  );

  it.effect("refuses a duplicate entry emitted by directory enumeration", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* fixture();
      makeTree(fx);
      const platform = yield* HostProcess.Platform;
      let firstBuffer: Buffer | undefined;
      let repeated = false;
      const load = nativeProbe((call, invoke) => {
        const result = invoke();
        if (call.funcName !== "__getdirentries64" && call.funcName !== "syscall") return result;
        const buffer = call.paramsValue[platform === "darwin" ? 1 : 2];
        if (!Buffer.isBuffer(buffer)) return result;
        if (result.value > 0) firstBuffer = Buffer.from(buffer.subarray(0, result.value));
        if (result.value === 0 && firstBuffer && !repeated) {
          repeated = true;
          firstBuffer.copy(buffer);
          return { ...result, value: firstBuffer.length };
        }
        return result;
      });
      const result = yield* Effect.result(
        onTree((tree) => tree.observe(fx.proof())).pipe(
          Effect.provide(Tree.layer),
          Effect.provideService(Tree.LoadSkillTreeNative, load),
        ),
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { reason: "conflict", cause: { reason: "changed" } },
      });
    }),
  );

  it.effect("observes and discards a root slot after the neutral parent disappears", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* fixture();
      makeTree(fx);
      const tree = yield* Tree.SkillMutationTree;
      const source = fx.proof();
      const image = yield* treeImage(source);
      yield* tree.quarantine(source, image, opId);
      const setup = fx.setupProof();
      yield* fx.fs.rename(fx.agents, fx.heldAgents);
      const slot = { kind: "quarantine", operationId: opId } as const;
      expect(yield* tree.observe(setup, slot)).toMatchObject({
        kind: "tree",
        digest: image.digest,
      });
      expect(yield* tree.discard(fx.setupProof(), image, opId)).toEqual(absent);
      expect(yield* fx.fs.exists(fx.path.join(fx.root, quarantine))).toBe(false);
    }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect("discards a verified read-only quarantined subtree", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* fixture();
      makeTree(fx);
      const directory = fx.path.join(fx.location, "read-only");
      const parked = fx.path.join(fx.root, quarantine, "read-only");
      NodeFS.mkdirSync(directory);
      NodeFS.writeFileSync(fx.path.join(directory, "child"), "preserved until discard");
      NodeFS.chmodSync(directory, 0o500);
      try {
        const tree = yield* Tree.SkillMutationTree;
        const proof = fx.proof();
        const image = yield* treeImage(proof);
        yield* tree.quarantine(proof, image, opId);
        expect(yield* tree.discard(fx.proof(), image, opId)).toEqual(absent);
      } finally {
        for (const name of [directory, parked]) {
          if (NodeFS.existsSync(name)) NodeFS.chmodSync(name, 0o700);
        }
      }
    }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect("repairs neither a foreign quarantined tree nor a mismatched definition proof", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* fixture();
      const tree = yield* Tree.SkillMutationTree;
      makeTree(fx);
      const proof = fx.proof();
      const image = yield* treeImage(proof);
      const original = image.entries.find((item) => item.path === "SKILL.md")!;
      const definition = fx.path.join(fx.location, "SKILL.md");
      NodeFS.renameSync(definition, fx.path.join(fx.temp, "original"));
      NodeFS.writeFileSync(definition, "skill");
      const source = { ...proof, sourceDefinition: { name: "SKILL.md", identity: original } };
      expect((yield* Effect.flip(tree.observe(source))).reason).toBe("conflict");
      expect((yield* Effect.flip(tree.quarantine(proof, image, opId))).reason).toBe("conflict");
      const current = yield* treeImage(proof);
      yield* tree.quarantine(proof, current, opId);
      const slot = fx.path.join(fx.root, quarantine);
      NodeFS.writeFileSync(fx.path.join(slot, "new.txt"), "person");
      const absentProof = fx.proof();
      const before = diskImage(fx.root);
      expect((yield* Effect.flip(tree.restore(absentProof, absent, opId, current))).reason).toBe(
        "conflict",
      );
      expect((yield* Effect.flip(tree.discard(absentProof, current, opId))).reason).toBe(
        "repair-required",
      );
      expect(diskImage(fx.root)).toEqual(before);
    }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect.each(["file", "hard-linked symlink"] as const)(
    "reverses an exchange that displaced a person's %s",
    (kind) =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture();
        NodeFS.symlinkSync(fx.materialized, fx.location);
        const proof = fx.proof();
        const link = yield* linkImage(proof).pipe(Effect.provide(Tree.layer));
        let exchanged = false;
        const load = nativeProbe((call, run) => {
          if (!exchanged && call.funcName.startsWith("renameat") && call.paramsValue[4] === 2) {
            exchanged = true;
            NodeFS.renameSync(fx.location, fx.path.join(fx.temp, "original"));
            if (kind === "file") NodeFS.writeFileSync(fx.location, "person");
            else {
              const other = fx.path.join(fx.temp, "person-link");
              NodeFS.symlinkSync("person-target", other);
              NodeChildProcess.execFileSync("/bin/ln", ["-P", other, fx.location], {
                stdio: "ignore",
              });
            }
          }
          return run();
        });
        const failure = yield* Effect.flip(
          onTree((tree) => tree.replaceLink(proof, link, fx.successor, opId)).pipe(
            Effect.provide(Tree.layer),
            Effect.provideService(Tree.LoadSkillTreeNative, load),
          ),
        );
        expect(failure.reason).toBe("conflict");
        if (kind === "file") expect(NodeFS.readFileSync(fx.location, "utf8")).toBe("person");
        else {
          expect(NodeFS.readlinkSync(fx.location)).toBe("person-target");
          expect(NodeFS.lstatSync(fx.location).nlink).toBe(2);
        }
        expect(NodeFS.readdirSync(fx.parent)).toEqual([fx.leaf]);
      }),
  );

  it.effect("reverses an exchange when the displaced target cannot be decoded", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* fixture();
      NodeFS.symlinkSync(fx.materialized, fx.location);
      const proof = fx.proof();
      const link = yield* linkImage(proof).pipe(Effect.provide(Tree.layer));
      let exchanged = false;
      let unreadable = false;
      const load = nativeProbe((call, invoke) => {
        const result = invoke();
        if (call.funcName.startsWith("renameat") && result.value === 0) exchanged = true;
        if (
          exchanged &&
          !unreadable &&
          call.funcName === "readlinkat" &&
          call.paramsValue[1] === swap
        ) {
          unreadable = true;
          return { ...result, value: 4096 };
        }
        return result;
      });
      const result = yield* Effect.result(
        onTree((tree) => tree.replaceLink(proof, link, fx.successor, opId)).pipe(
          Effect.provide(Tree.layer),
          Effect.provideService(Tree.LoadSkillTreeNative, load),
        ),
      );
      expect(unreadable).toBe(true);
      expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "conflict" } });
      expect(NodeFS.readdirSync(fx.parent)).toEqual([fx.leaf]);
      expect(NodeFS.readlinkSync(fx.location)).toBe(fx.materialized);
    }),
  );

  it.effect.each(["ENOENT", "ENOSYS", "EOPNOTSUPP", "ESTALE", "EINVAL"] as const)(
    "reports %s from a failed exchange and clears the verified staging link",
    (code) =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture();
        NodeFS.symlinkSync(fx.materialized, fx.location);
        const proof = fx.proof();
        const link = yield* linkImage(proof).pipe(Effect.provide(Tree.layer));
        const load = nativeProbe((call, invoke) =>
          call.funcName.startsWith("renameat") && call.paramsValue[4] === 2
            ? { ...injectedIo, errnoCode: NodeOS.constants.errno[code] }
            : invoke(),
        );
        const result = yield* Effect.result(
          onTree((tree) => tree.replaceLink(proof, link, fx.successor, opId)).pipe(
            Effect.provide(Tree.layer),
            Effect.provideService(Tree.LoadSkillTreeNative, load),
          ),
        );
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            reason: code === "ENOENT" || code === "ESTALE" ? "conflict" : "unsupported",
            cause: {
              code:
                code === "EOPNOTSUPP" &&
                NodeOS.constants.errno.EOPNOTSUPP === NodeOS.constants.errno.ENOTSUP
                  ? "ENOTSUP"
                  : code,
            },
          },
        });
        expect(NodeFS.readdirSync(fx.parent)).toEqual([fx.leaf]);
        expect(NodeFS.readlinkSync(fx.location)).toBe(fx.materialized);
      }),
  );

  it.effect("rejects a 4096-byte link literal before calling symlinkat", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* fixture();
      const proof = fx.proof();
      const load = nativeProbe((call, invoke) =>
        call.funcName === "symlinkat" ? injectedIo : invoke(),
      );
      const result = yield* Effect.result(
        onTree((tree) => tree.placeLink(proof, absent, "/" + "é".repeat(2047) + "x")).pipe(
          Effect.provide(Tree.layer),
          Effect.provideService(Tree.LoadSkillTreeNative, load),
        ),
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { reason: "conflict", cause: { reason: "invalid-name" } },
      });
      expect(NodeFS.readdirSync(fx.parent)).toEqual([]);
    }),
  );

  it.effect("preserves an unexpected postimage after a link publication", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* fixture();
      const proof = fx.proof();
      let replaced = false;
      const load = nativeProbe((call, invoke) => {
        const result = invoke();
        if (!replaced && call.funcName === "fsync") {
          replaced = true;
          NodeFS.renameSync(fx.location, fx.path.join(fx.temp, "original"));
          NodeFS.symlinkSync(fx.materialized, fx.location);
        }
        return result;
      });
      const failure = yield* Effect.flip(
        onTree((tree) => tree.placeLink(proof, absent, fx.materialized)).pipe(
          Effect.provide(Tree.layer),
          Effect.provideService(Tree.LoadSkillTreeNative, load),
        ),
      );
      expect(failure.reason).toBe("repair-required");
      expect(NodeFS.readlinkSync(fx.location)).toBe(fx.materialized);
      expect(NodeFS.readlinkSync(fx.path.join(fx.temp, "original"))).toBe(fx.materialized);
    }),
  );

  it.effect("refuses case-variant siblings on all volumes without clobbering (R-70)", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* fixture();
      const tree = yield* Tree.SkillMutationTree;
      const proof = fx.proof();
      const upper = fx.path.join(fx.parent, fx.leaf.toUpperCase());
      NodeFS.writeFileSync(upper, "person");
      const result = yield* Effect.result(tree.publishCopy(proof, absent, opId, copy));
      expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "conflict" } });
      expect(NodeFS.readFileSync(upper, "utf8")).toBe("person");
      expect(NodeFS.readdirSync(fx.root)).toEqual([".agents"]);

      // Also prove case-sensitive lookup semantics (exact statAt returns absent while uppercase
      // sibling is present in the directory) fail with conflict on case-insensitive hosts too.
      const caseSensitiveLoad: typeof openSkillTreeNative = (...args) => {
        const library = openSkillTreeNative(...args);
        return {
          ...library,
          native: {
            ...library.native,
            statAt(fd, name) {
              return name === fx.leaf ? null : library.native.statAt(fd, name);
            },
          },
        };
      };
      const caseSensitiveResult = yield* Effect.result(
        onTree((t) => t.publishCopy(proof, absent, opId, copy)).pipe(
          Effect.provide(Tree.layer),
          Effect.provideService(Tree.LoadSkillTreeNative, caseSensitiveLoad),
        ),
      );
      expect(caseSensitiveResult).toMatchObject({
        _tag: "Failure",
        failure: { reason: "conflict" },
      });
      expect(NodeFS.readFileSync(upper, "utf8")).toBe("person");
      expect(NodeFS.readdirSync(fx.root)).toEqual([".agents"]);
    }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect.each(["case", "NFKC"] as const)("rejects %s copy collisions before staging", (form) =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* fixture();
      const names = form === "case" ? ["a", "A"] : ["ff", "ﬀ"];
      const files = names.map((path) => ({ path, bytes: Buffer.from("data"), executable: false }));
      const descriptorDigest = sha256Digest(
        JSON.stringify(names.toSorted().map((name) => [name, sha256Digest("data"), 4, false])),
      );
      const result = yield* Effect.result(
        onTree((tree) => tree.publishCopy(fx.proof(), absent, opId, { files, descriptorDigest })),
      );
      expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "conflict" } });
      expect(NodeFS.readdirSync(fx.root)).toEqual([".agents"]);
    }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect("checks the expected stage identity before opening or reading its contents", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* fixture();
      let opened = 0;
      let reads = 0;
      const load: typeof openSkillTreeNative = (...args) => {
        const library = openSkillTreeNative(...args);
        return {
          ...library,
          native: {
            ...library.native,
            openDirectory(fd, name) {
              if (name === stage) opened++;
              return library.native.openDirectory(fd, name);
            },
            statAt(fd, name) {
              const stat = library.native.statAt(fd, name);
              return name === stage && opened > 0 && stat ? { ...stat, ino: stat.ino + 1n } : stat;
            },
            read(fd, bytes) {
              reads++;
              return library.native.read(fd, bytes);
            },
          },
        };
      };
      const result = yield* Effect.result(
        onTree((tree) => tree.publishCopy(fx.proof(), absent, opId, copy)).pipe(
          Effect.provide(Tree.layer),
          Effect.provideService(Tree.LoadSkillTreeNative, load),
        ),
      );
      expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "repair-required" } });
      expect(opened).toBe(1);
      expect(reads).toBe(0);
    }),
  );

  it.effect(
    "runs the folded-name scan before the final stage identity and mode check immediately preceding rename (R-78)",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture();
        let afterChmod = false;
        const postChmodCalls: Array<string> = [];
        const load: typeof openSkillTreeNative = (...args) => {
          const library = openSkillTreeNative(...args);
          return {
            ...library,
            native: {
              ...library.native,
              chmod(fd, mode) {
                afterChmod = true;
                postChmodCalls.length = 0;
                return library.native.chmod(fd, mode);
              },
              names(fd, options) {
                if (afterChmod) postChmodCalls.push("scan");
                return library.native.names(fd, options);
              },
              statAt(fd, name) {
                if (afterChmod && name === stage) postChmodCalls.push("stat-stage");
                return library.native.statAt(fd, name);
              },
              rename(sourceFd, sourceName, destinationFd, destinationName, mode) {
                if (afterChmod && sourceName === stage) postChmodCalls.push("rename");
                return library.native.rename(
                  sourceFd,
                  sourceName,
                  destinationFd,
                  destinationName,
                  mode,
                );
              },
            },
          };
        };
        const image = yield* onTree((tree) =>
          tree.publishCopy(fx.proof(), absent, opId, copy),
        ).pipe(Effect.provide(Tree.layer), Effect.provideService(Tree.LoadSkillTreeNative, load));
        expect(image.descriptorDigest).toBe(copy.descriptorDigest);
        expect(postChmodCalls.slice(0, 3)).toEqual(["scan", "stat-stage", "rename"]);
      }),
  );

  it.effect("keeps the stage private until publishing with checkout modes", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* fixture();
      const mask = Number.parseInt(
        NodeChildProcess.execFileSync("/bin/sh", ["-c", "umask"], { encoding: "utf8" }).trim(),
        8,
      );
      const mode = (path: string) => NodeFS.lstatSync(path).mode & 0o777;
      const slot = fx.path.join(fx.root, stage);
      const beforeWrites: number[] = [];
      const beforeRename: number[] = [];
      const load = nativeProbe((call, invoke) => {
        if (call.funcName === "write") beforeWrites.push(mode(slot));
        if (call.funcName.startsWith("renameat")) beforeRename.push(mode(slot));
        return invoke();
      });
      const uninjectedProbesBefore = Tree.getCopyMaskProbeCount();
      const [image, secondUninjected] = yield* onTree((tree) =>
        Effect.all([
          tree.publishCopy(fx.proof(), absent, opId, copy),
          tree.publishCopy({ ...fx.proof(), leaf: "second-skill" }, absent, opId, copy),
        ]),
      ).pipe(Effect.provide(Tree.layer), Effect.provideService(Tree.LoadSkillTreeNative, load));
      expect(Tree.getCopyMaskProbeCount() - uninjectedProbesBefore).toBe(2);
      expect(secondUninjected.descriptorDigest).toBe(copy.descriptorDigest);
      expect(beforeWrites).toEqual([0o700, 0o700, 0o700, 0o700]);
      expect(beforeRename).toEqual([0o777 & ~mask, 0o777 & ~mask]);
      const expectedModes = [
        ["", 0o777 & ~mask],
        ["SKILL.md", 0o666 & ~mask],
        ["bin", 0o777 & ~mask],
        ["bin/run", 0o777 & ~mask],
      ];
      expect(image.entries.map(({ path, mode }) => [path, mode & 0o777])).toEqual(expectedModes);
      expect(image.descriptorDigest).toBe(copy.descriptorDigest);

      const probesBefore = Tree.getCopyMaskProbeCount();
      const fxInjected = yield* fixture();
      const injectedSlot = fxInjected.path.join(fxInjected.root, stage);
      const injectedWrites: number[] = [];
      const injectedRename: number[] = [];
      const injectedLoad = nativeProbe((call, invoke) => {
        if (call.funcName === "write") injectedWrites.push(mode(injectedSlot));
        if (call.funcName.startsWith("renameat")) injectedRename.push(mode(injectedSlot));
        return invoke();
      });
      const injectedImage = yield* onTree((tree) =>
        tree.publishCopy(fxInjected.proof(), absent, opId, copy),
      ).pipe(
        Effect.provide(Tree.layer),
        Effect.provideService(Tree.LoadSkillTreeNative, injectedLoad),
        Effect.provideService(Tree.SkillCopyMask, mask),
      );
      expect(Tree.getCopyMaskProbeCount()).toBe(probesBefore);
      expect(injectedWrites).toEqual([0o700, 0o700]);
      expect(injectedRename).toEqual([0o777 & ~mask]);
      expect(injectedImage.entries.map(({ path, mode }) => [path, mode & 0o777])).toEqual(
        expectedModes,
      );
      expect(injectedImage.descriptorDigest).toBe(copy.descriptorDigest);

      const altMask = mask === 0o027 ? 0o077 : 0o027;
      const fxAlt = yield* fixture();
      const altImage = yield* onTree((tree) =>
        tree.publishCopy(fxAlt.proof(), absent, opId, copy),
      ).pipe(Effect.provide(Tree.layer), Effect.provideService(Tree.SkillCopyMask, altMask));
      expect(Tree.getCopyMaskProbeCount()).toBe(probesBefore);
      expect(altImage.entries.map(({ path, mode }) => [path, mode & 0o777])).toEqual([
        ["", 0o777 & ~altMask],
        ["SKILL.md", 0o666 & ~altMask],
        ["bin", 0o777 & ~altMask],
        ["bin/run", 0o777 & ~altMask],
      ]);
    }),
  );

  it.effect("preserves Linux set-group-ID inheritance during Setup and Copy", () =>
    Effect.gen(function* () {
      // Darwin does not inherit set-group-ID onto directories.
      if ((yield* HostProcess.Platform) !== "linux") return;
      const fx = yield* fixture("missing");
      NodeFS.chmodSync(fx.root, 0o2775);
      const tree = yield* Tree.SkillMutationTree;
      const first = yield* tree.createSetupParent(fx.setupProof(), [null, null]);
      yield* tree.createSetupParent(fx.setupProof(), first);
      const result = yield* tree.publishCopy(fx.proof(), absent, opId, copy);
      expect(NodeFS.lstatSync(fx.agents).mode & 0o2000).toBe(0o2000);
      expect(
        result.entries.filter(({ kind }) => kind === "directory").map(({ mode }) => mode & 0o2000),
      ).toEqual([0o2000, 0o2000]);
    }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect("accepts inherited set-group-ID in the new Setup directory stat", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* fixture("missing");
      const load: typeof openSkillTreeNative = (...args) => {
        const library = openSkillTreeNative(...args);
        return {
          ...library,
          native: {
            ...library.native,
            statAt(fd, name) {
              const stat = library.native.statAt(fd, name);
              return name === ".agents" && stat ? { ...stat, mode: stat.mode | 0o2000 } : stat;
            },
          },
        };
      };
      yield* onTree((tree) => tree.createSetupParent(fx.setupProof(), [null, null])).pipe(
        Effect.provide(Tree.layer),
        Effect.provideService(Tree.LoadSkillTreeNative, load),
      );
      expect(NodeFS.lstatSync(fx.agents).isDirectory()).toBe(true);
    }),
  );

  it.effect("refuses a staging descriptor reporting another device before writing files", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* fixture();
      const proof = fx.proof();
      const load: typeof openSkillTreeNative = (...args) => {
        const opened = openSkillTreeNative(...args);
        const native = opened.native;
        let stageFd: number | undefined;
        return {
          ...opened,
          native: {
            ...native,
            openDirectory: (fd, name) => {
              const child = native.openDirectory(fd, name);
              if (name === stage) stageFd = child;
              return child;
            },
            stat: (fd) => {
              const result = native.stat(fd);
              return fd === stageFd ? { ...result, dev: result.dev + 1n } : result;
            },
          },
        };
      };
      const result = yield* Effect.flip(
        onTree((tree) => tree.publishCopy(proof, absent, opId, copy)).pipe(
          Effect.provide(Tree.layer),
          Effect.provideService(Tree.LoadSkillTreeNative, load),
        ),
      );
      expect(result).toMatchObject({
        reason: "repair-required",
        cause: { reason: "cross-device" },
      });
      expect(NodeFS.readdirSync(fx.path.join(fx.root, stage))).toEqual([]);
      expect(diskImage(fx.location)).toBeNull();
    }),
  );

  it.effect("closes every descriptor when interrupted after holding the parents", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* fixture();
      const proof = fx.proof();
      const held = yield* Deferred.make<void>();
      const opened = new Set<number>();
      const load = nativeProbe((call, run) => {
        const result = run();
        if (call.funcName === "openat" && result.value >= 0) opened.add(result.value);
        if (call.funcName === "close") opened.delete(Number(call.paramsValue[0]));
        return result;
      });
      const op = onTree((tree) => tree.placeLink(proof, absent, fx.materialized)).pipe(
        Effect.provide(Tree.layer),
        Effect.provideService(Tree.LoadSkillTreeNative, load),
        Effect.provideService(
          Tree.BeforeSkillTreeAction,
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      );
      const fiber = yield* Effect.forkChild(op);
      yield* Deferred.await(held);
      expect(opened.size).toBe(3);
      yield* Fiber.interrupt(fiber);
      expect(opened.size).toBe(0);
      expect(diskImage(fx.location)).toBeNull();
    }),
  );

  it.effect.each(actions)("%s returns unsupported when the native addon cannot load", (action) =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const { fx, run } = yield* scenario(action).pipe(Effect.provide(Tree.layer));
      const before = diskImage(fx.root);
      const load: typeof openSkillTreeNative = (platform, arch) =>
        openSkillTreeNative(platform, arch, () => {
          throw new Error("missing addon");
        });
      const outcome = yield* Effect.flip(
        run.pipe(
          Effect.provide(Tree.layer),
          Effect.provideService(Tree.LoadSkillTreeNative, load),
          Effect.asVoid,
        ),
      );
      expect(outcome).toMatchObject({ reason: "unsupported", cause: { call: "load" } });
      expect(diskImage(fx.root)).toEqual(before);
    }),
  );

  const verifyActionFaultPrefix = (
    action: Action,
    options?: {
      readonly splitMonitorDirectoryBatches?: boolean;
      readonly splitFaultDirectoryBatches?: boolean;
    },
  ) =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const { fx, run } = yield* scenario(action).pipe(Effect.provide(Tree.layer));
      const initial = diskFingerprint(fx);
      const trace: Array<{ call: string; before: string; repair: boolean }> = [];
      const descriptors = new Set<number>();
      let inspectingQuarantine = false;
      const monitorReads = createDirectoryReadTracker();
      const monitorBatches = new Map<number, Buffer>();
      const monitor = nativeProbe((call, invoke) => {
        if (!monitorReads.isContinuationRead(call)) {
          const before = diskFingerprint(fx);
          if (action === "discard" && call.paramsValue[1] === quarantine) {
            inspectingQuarantine = true;
          }
          const exchange = action === "replace" && call.funcName.startsWith("renameat");
          trace.push({
            call: call.funcName,
            before: exchange ? initial : before,
            repair: inspectingQuarantine || (!exchange && before !== initial),
          });
        }
        const outcome = options?.splitMonitorDirectoryBatches
          ? invokeWithShortDirectoryBatch(call, invoke, monitorBatches)
          : invoke();
        monitorReads.onClose(call);
        countDescriptors(call, outcome, descriptors);
        return outcome;
      });
      yield* run.pipe(
        Effect.provide(Tree.layer),
        Effect.provideService(Tree.LoadSkillTreeNative, monitor),
      );
      expect(descriptors.size).toBe(0);
      expect(trace.length).toBeGreaterThan(0);
      for (const [index, cut] of trace.entries()) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const next = yield* scenario(action).pipe(Effect.provide(Tree.layer));
            let position = 0;
            let reached = false;
            let observedCall: string | undefined;
            const faultReads = createDirectoryReadTracker();
            const pendingBatches = new Map<number, Buffer>();
            const fault = nativeProbe((call, invoke) => {
              const failNow = !faultReads.isContinuationRead(call) && position++ === index;
              if (failNow) {
                reached = true;
                observedCall = call.funcName;
                if (call.funcName !== "close") return injectedIo;
              }
              const result = options?.splitFaultDirectoryBatches
                ? invokeWithShortDirectoryBatch(call, invoke, pendingBatches)
                : invoke();
              faultReads.onClose(call);
              countDescriptors(call, result, descriptors);
              return failNow ? injectedIo : result;
            });
            const outcome = yield* Effect.flip(
              next.run.pipe(
                Effect.provide(Tree.layer),
                Effect.provideService(Tree.LoadSkillTreeNative, fault),
                Effect.asVoid,
              ),
            );
            expect(reached, `call ${index}: ${cut.call}`).toBe(true);
            expect(observedCall, `call ${index}: ${cut.call}`).toBe(cut.call);
            expect(diskFingerprint(next.fx), `disk after ${index}: ${cut.call}`).toBe(cut.before);
            expect(outcome.reason, `reason after ${index}: ${cut.call}`).toBe(
              cut.repair ? "repair-required" : "io",
            );
            expect(descriptors.size, `descriptors after ${index}: ${cut.call}`).toBe(0);
          }),
        );
      }
    });

  it.effect.each(actions)(
    "%s preserves the exact disk prefix after every failed native call",
    (action) => verifyActionFaultPrefix(action),
  );

  it.effect(
    "publish preserves fault alignment and closes descriptors across short directory-read batches",
    () =>
      Effect.andThen(
        verifyActionFaultPrefix("publish", { splitFaultDirectoryBatches: true }),
        verifyActionFaultPrefix("publish", { splitMonitorDirectoryBatches: true }),
      ),
  );

  it.effect.each([
    ["setup-reservation", 1, "closed", 0],
    ["first-image", 2, "continuable", 1],
    ["first-marker", 3, "continuable", 1],
    ["second-image", 4, "continuable", 2],
    ["second-marker", 5, "continuable", 2],
    ["setup-finish", 6, "applied", 2],
    ["install-reservation", 7, "closed", 0],
    ["install-leftover", 7, "repair-required", 0],
    ["link-image", 8, "continuable", 1],
    ["link-marker", 9, "continuable", 1],
    ["ambiguous-link", 8, "repair-required", 0],
    ["install-finish", 10, "applied", 1],
  ] as const)(
    "classifies separate Setup and install operations restarted after %s",
    ([point, cut, status, visible]) =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture("missing");
        const tree = yield* Tree.SkillMutationTree;
        const config = ServerConfig.layerTest(fx.root, fx.path.join(fx.temp, "journal"));
        const { dbPath, stateDir } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(config));
        yield* fx.fs.makeDirectory(stateDir, { recursive: true });
        const db = NodeSqliteClient.layer({ filename: dbPath });
        yield* runMigrations().pipe(Effect.provide(db));
        const journal = Journal.layer.pipe(Layer.provide(Layer.merge(db, config)));
        const use = <A, E, R>(program: Effect.Effect<A, E, R>) =>
          program.pipe(Effect.provide(Layer.fresh(journal)));
        const issuerSessionId = AuthSessionId.make("fixture-session");
        const setupRequest = SkillOperationRequestId.make("setup");
        const installRequest = SkillOperationRequestId.make("install");
        const plan = {
          issuerSessionId,
          preconditionDigest: "a".repeat(64),
          plan: { fixture: "setup-and-link" },
        };
        const steps = (images: string[]) =>
          images.map((postimage) => ({
            preimage: "absent",
            postimage,
            undo: new Uint8Array([0]),
          }));
        let writes = 0;
        const write = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.suspend(() => (writes++ === cut ? Effect.die("injected restart") : effect));
        const stopped = yield* use(
          Effect.gen(function* () {
            const journal = yield* Journal.SkillOperationJournal;
            const setup = fx.setupProof();
            const reservation = yield* write(
              journal.reserve({
                ...plan,
                requestId: setupRequest,
                targetIdentity: setup.targetIdentity,
                kind: "setup",
                steps: steps(["agents", "skills"]),
              }),
            );
            if (reservation.kind !== "reserved")
              throw new Error("Expected a fresh Setup reservation");
            const setupId = reservation.operation.opId;
            const first = yield* write(tree.createSetupParent(setup, [null, null]));
            yield* write(journal.markStepDone(setupId, 0));
            yield* write(tree.createSetupParent(fx.setupProof(), first));
            yield* write(journal.markStepDone(setupId, 1));
            yield* write(journal.finish(setupId, "applied"));
            const leaf = fx.proof();
            const install = yield* write(
              journal.reserve({
                ...plan,
                requestId: installRequest,
                targetIdentity: leaf.targetIdentity,
                kind: "install-link",
                steps: steps(["link"]),
              }),
            );
            if (install.kind !== "reserved")
              throw new Error("Expected a fresh install reservation");
            const installId = install.operation.opId;
            if (point === "install-leftover") {
              yield* fx.fs.makeDirectory(fx.path.join(fx.root, `.t3-skill-stage-${installId}`));
            }
            yield* write(tree.placeLink(leaf, absent, fx.materialized));
            yield* write(journal.markStepDone(installId, 0));
            yield* write(journal.finish(installId, "applied"));
            yield* write(Effect.void);
          }),
        ).pipe(Effect.exit);
        expect(Exit.isFailure(stopped)).toBe(true);
        expect(String(stopped)).toContain("injected restart");
        if (point === "ambiguous-link") {
          NodeFS.renameSync(fx.location, fx.path.join(fx.temp, "original"));
          NodeFS.writeFileSync(fx.location, "person");
        }
        yield* use(
          Effect.gen(function* () {
            const journal = yield* Journal.SkillOperationJournal;
            const results = yield* journal.classifyOnStart((operation) =>
              Effect.gen(function* () {
                const proof = fx.setupProof();
                const leftover = yield* tree.listLeftovers(proof).pipe(Effect.result);
                if (
                  leftover._tag === "Failure" ||
                  leftover.success.some((slot) => slot.operationId === operation.opId)
                )
                  return null;
                if (operation.kind === "setup") {
                  const [agents, skills] = proof.parents;
                  return [
                    agents === null ? "absent" : "agents",
                    skills === null ? "absent" : "skills",
                  ];
                }
                const image = yield* Effect.result(tree.observe(fx.proof()));
                if (image._tag === "Failure") return null;
                if (image.success.kind === "absent") return ["absent"];
                return image.success.kind === "link" && image.success.target === fx.materialized
                  ? ["link"]
                  : null;
              }),
            );
            const setup = yield* journal.findByRequest(issuerSessionId, setupRequest);
            const install = yield* journal.findByRequest(issuerSessionId, installRequest);
            expect(setup).toMatchObject({
              kind: "setup",
              targetIdentity: fx.setupProof().targetIdentity,
            });
            if (cut >= 6) expect(setup?.status).toBe("applied");
            if (cut < 7) expect(install).toBeUndefined();
            else {
              expect(install).toMatchObject({
                kind: "install-link",
                targetIdentity: fx.proof().targetIdentity,
              });
              expect(install?.targetIdentity).not.toBe(setup?.targetIdentity);
            }
            const operation = cut < 7 ? setup : install;
            if (status === "applied") {
              expect(results).toEqual([]);
              expect(operation?.status).toBe("applied");
            } else {
              expect(results).toHaveLength(1);
              expect(results[0]).toMatchObject({ kind: status });
              expect(operation?.status).toBe(
                status === "closed"
                  ? "conflict"
                  : status === "continuable"
                    ? "pending"
                    : "repair-required",
              );
              if (status === "continuable") {
                expect(results[0]).toMatchObject({ visibleSteps: visible });
                expect(operation?.steps.filter((step) => step.state === "done")).toHaveLength(
                  cut < 7 ? Math.floor((cut - 1) / 2) : cut - 8,
                );
              }
            }
          }),
        );
      }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect("applies R-28 umask 027 modes to Setup neutral and Claude directories", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* fixture("missing");
      const mask = 0o027;
      const probesBefore = Tree.getCopyMaskProbeCount();
      const created = yield* onTree((tree) =>
        Effect.gen(function* () {
          const first = yield* tree.createSetupParent(fx.setupProof(), [null, null]);
          const second = yield* tree.createSetupParent(fx.setupProof(), first);
          const claudeId = yield* tree.createSetupClaudeParent(fx.setupProof(), second);
          const alias = yield* tree.createSetupClaudeAlias(fx.setupProof(), second, claudeId);
          return { first, second, claudeId, alias };
        }),
      ).pipe(Effect.provide(Tree.layer), Effect.provideService(Tree.SkillCopyMask, mask));
      expect(Tree.getCopyMaskProbeCount()).toBe(probesBefore);
      expect(NodeFS.lstatSync(fx.agents).mode & 0o777).toBe(0o750);
      expect(NodeFS.lstatSync(fx.parent).mode & 0o777).toBe(0o750);
      const claudePath = fx.path.join(fx.root, ".claude");
      const aliasPath = fx.path.join(claudePath, "skills");
      expect(NodeFS.lstatSync(claudePath).mode & 0o777).toBe(0o750);
      expect(NodeFS.lstatSync(aliasPath).isSymbolicLink()).toBe(true);
      expect(NodeFS.readlinkSync(aliasPath)).toBe("../.agents/skills");
      expect(created.alias.target).toBe("../.agents/skills");
    }),
  );

  it.effect("preserves inherited SGID with R-28 modes across Setup directories", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* fixture("missing");
      const mask = 0o027;
      const platform = yield* HostProcess.Platform;
      if (platform === "linux") {
        NodeFS.chmodSync(fx.root, 0o2775);
        yield* onTree((tree) =>
          Effect.gen(function* () {
            const first = yield* tree.createSetupParent(fx.setupProof(), [null, null]);
            const second = yield* tree.createSetupParent(fx.setupProof(), first);
            yield* tree.createSetupClaudeParent(fx.setupProof(), second);
          }),
        ).pipe(Effect.provide(Tree.layer), Effect.provideService(Tree.SkillCopyMask, mask));
        for (const dir of [fx.agents, fx.parent, fx.path.join(fx.root, ".claude")]) {
          const stat = NodeFS.lstatSync(dir);
          expect(stat.mode & 0o2777).toBe(0o2750);
        }
        return;
      }
      // On Darwin, verify through native stat/chmod interception that an inherited SGID bit is preserved alongside 0777 & ~mask.
      const chmodModes: number[] = [];
      const load: typeof openSkillTreeNative = (...args) => {
        const library = openSkillTreeNative(...args);
        const sgidFds = new Set<number>();
        return {
          ...library,
          native: {
            ...library.native,
            statAt(fd, name) {
              const stat = library.native.statAt(fd, name);
              return (name === ".agents" || name === ".claude") && stat
                ? { ...stat, mode: stat.mode | 0o2000 }
                : stat;
            },
            openDirectory(fd, name) {
              const opened = library.native.openDirectory(fd, name);
              if (name === ".agents" || name === ".claude") sgidFds.add(opened);
              return opened;
            },
            stat(fd) {
              const stat = library.native.stat(fd);
              return sgidFds.has(fd) ? { ...stat, mode: stat.mode | 0o2000 } : stat;
            },
            chmod(fd, mode) {
              chmodModes.push(mode);
              library.native.chmod(fd, mode & 0o777);
            },
          },
        };
      };
      yield* onTree((tree) =>
        Effect.gen(function* () {
          const first = yield* tree.createSetupParent(fx.setupProof(), [null, null]);
          const second = yield* tree.createSetupParent(fx.setupProof(), first);
          yield* tree.createSetupClaudeParent(fx.setupProof(), second);
        }),
      ).pipe(
        Effect.provide(Tree.layer),
        Effect.provideService(Tree.LoadSkillTreeNative, load),
        Effect.provideService(Tree.SkillCopyMask, mask),
      );
      expect(chmodModes).toEqual([0o2750, 0o750, 0o2750]);
    }),
  );

  it.effect(
    "removes owned Claude alias and empty Setup directories in reverse order and preserves used directories",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture("missing");
        const claudePath = fx.path.join(fx.root, ".claude");
        const aliasPath = fx.path.join(claudePath, "skills");
        const setup = yield* onTree((tree) =>
          Effect.gen(function* () {
            const first = yield* tree.createSetupParent(fx.setupProof(), [null, null]);
            const second = yield* tree.createSetupParent(fx.setupProof(), first);
            const claudeId = yield* tree.createSetupClaudeParent(fx.setupProof(), second);
            const alias = yield* tree.createSetupClaudeAlias(fx.setupProof(), second, claudeId);
            return { agentsId: first[0]!, skillsId: second[1]!, claudeId, alias };
          }),
        ).pipe(Effect.provide(Tree.layer), Effect.provideService(Tree.SkillCopyMask, 0o027));

        // Refuse removing a foreign alias target or a used directory, preserving contents.
        const wrongTarget = yield* Effect.flip(
          onTree((tree) =>
            tree.removeSetupClaudeAlias(fx.setupProof(), setup.claudeId, {
              ...setup.alias,
              target: "../other/skills",
            }),
          ).pipe(Effect.provide(Tree.layer)),
        );
        expect(wrongTarget.reason).toBe("conflict");
        expect(NodeFS.readlinkSync(aliasPath)).toBe("../.agents/skills");

        const userFile = fx.path.join(fx.parent, "keep.txt");
        NodeFS.writeFileSync(userFile, "keep-me");
        const observedUsed = yield* onTree((tree) =>
          tree.observeSetup(fx.setupProof(), { includeClaude: true }),
        ).pipe(Effect.provide(Tree.layer));
        expect(observedUsed.agentsSkills).toMatchObject({ kind: "directory", empty: false });
        expect(observedUsed.claude).toMatchObject({ kind: "directory", hasOtherEntries: false });
        expect(observedUsed.claudeSkills).toMatchObject({
          kind: "link",
          target: "../.agents/skills",
        });

        const usedSkillsErr = yield* Effect.flip(
          onTree((tree) =>
            tree.removeSetupDirectory(fx.setupProof(), "agents-skills", setup.skillsId),
          ).pipe(Effect.provide(Tree.layer)),
        );
        expect(usedSkillsErr.reason).toBe("conflict");
        expect(NodeFS.readFileSync(userFile, "utf8")).toBe("keep-me");

        // Remove the user file and verify full checked reverse removal.
        NodeFS.unlinkSync(userFile);
        yield* onTree((tree) =>
          Effect.gen(function* () {
            yield* tree.removeSetupClaudeAlias(fx.setupProof(), setup.claudeId, setup.alias);
            yield* tree.removeSetupDirectory(fx.setupProof(), "claude", setup.claudeId);
            yield* tree.removeSetupDirectory(fx.setupProof(), "agents-skills", setup.skillsId);
            yield* tree.removeSetupDirectory(fx.setupProof(), "agents", setup.agentsId);
          }),
        ).pipe(Effect.provide(Tree.layer));
        expect(diskImage(claudePath)).toBeNull();
        expect(diskImage(fx.agents)).toBeNull();
      }),
  );

  it.effect(
    "confines Claude alias creation and Setup reversals to held descriptors across path swaps",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture("present");
        const claudePath = fx.path.join(fx.root, ".claude");
        const heldClaude = fx.path.join(fx.root, ".held-claude");
        const decoyClaude = fx.path.join(fx.temp, "decoy-claude");
        NodeFS.mkdirSync(decoyClaude);
        const second: Tree.SetupImage = [
          fx.setupProof().parents[0]!.identity,
          fx.setupProof().parents[1]!.identity,
        ];
        const claudeId = yield* onTree((tree) =>
          tree.createSetupClaudeParent(fx.setupProof(), second),
        ).pipe(Effect.provide(Tree.layer), Effect.provideService(Tree.SkillCopyMask, 0o027));

        const swapClaude = () => {
          NodeFS.renameSync(claudePath, heldClaude);
          NodeFS.symlinkSync(decoyClaude, claudePath);
        };
        const decoyBefore = diskImage(decoyClaude);

        // Create alias while .claude is swapped after opening: acts on held .claude, decoy untouched.
        const alias = yield* onTree((tree) =>
          tree.createSetupClaudeAlias(fx.setupProof(), second, claudeId),
        ).pipe(
          Effect.provide(Tree.layer),
          Effect.provideService(Tree.BeforeSkillTreeAction, Effect.sync(swapClaude)),
        );
        expect(NodeFS.readlinkSync(fx.path.join(heldClaude, "skills"))).toBe("../.agents/skills");
        expect(diskImage(decoyClaude)).toEqual(decoyBefore);

        // Pre-swapped .claude symlink must refuse without following.
        const preSwapErr = yield* Effect.flip(
          onTree((tree) => tree.removeSetupClaudeAlias(fx.setupProof(), claudeId, alias)).pipe(
            Effect.provide(Tree.layer),
          ),
        );
        expect(preSwapErr.reason).toBe("conflict");
        expect(NodeFS.readlinkSync(fx.path.join(heldClaude, "skills"))).toBe("../.agents/skills");

        // Restore .claude and test removal across a mid-step swap.
        NodeFS.unlinkSync(claudePath);
        NodeFS.renameSync(heldClaude, claudePath);
        yield* onTree((tree) => tree.removeSetupClaudeAlias(fx.setupProof(), claudeId, alias)).pipe(
          Effect.provide(Tree.layer),
          Effect.provideService(Tree.BeforeSkillTreeAction, Effect.sync(swapClaude)),
        );
        expect(diskImage(fx.path.join(heldClaude, "skills"))).toBeNull();
        expect(diskImage(decoyClaude)).toEqual(decoyBefore);

        // Restore .claude and remove .agents/skills across a swap of .agents.
        NodeFS.unlinkSync(claudePath);
        NodeFS.renameSync(heldClaude, claudePath);
        const decoyAgentsBefore = diskImage(fx.decoy);
        yield* onTree((tree) =>
          tree.removeSetupDirectory(fx.setupProof(), "agents-skills", second[1]!),
        ).pipe(
          Effect.provide(Tree.layer),
          Effect.provideService(Tree.BeforeSkillTreeAction, Effect.sync(fx.swap)),
        );
        expect(diskImage(fx.heldParent)).toBeNull();
        expect(diskImage(fx.decoy)).toEqual(decoyAgentsBefore);
      }),
  );

  it.effect("observeSetup reports unexpected symlinks, nested repos, and sibling entries", () =>
    Effect.gen(function* () {
      if (!(yield* isPosix)) return;
      const fx = yield* fixture("present");
      const claudePath = fx.path.join(fx.root, ".claude");
      NodeFS.symlinkSync(fx.decoy, claudePath);
      NodeFS.writeFileSync(fx.path.join(fx.agents, "extra.txt"), "extra");
      const observed = yield* onTree((tree) =>
        tree.observeSetup(fx.setupProof(), { includeClaude: true }),
      ).pipe(Effect.provide(Tree.layer));
      expect(observed.agents).toMatchObject({
        kind: "directory",
        empty: false,
        hasOtherEntries: true,
      });
      expect(observed.agentsSkills).toMatchObject({ kind: "directory", empty: true });
      expect(observed.claude).toEqual({ kind: "unexpected", entryKind: "link" });
      expect(observed.claudeSkills).toEqual({ kind: "absent" });

      NodeFS.unlinkSync(claudePath);
      NodeFS.mkdirSync(claudePath);
      NodeFS.mkdirSync(fx.path.join(claudePath, ".git"));
      const nestedRepo = yield* onTree((tree) =>
        tree.observeSetup(fx.setupProof(), { includeClaude: true }),
      ).pipe(Effect.provide(Tree.layer));
      expect(nestedRepo.claude).toEqual({ kind: "unexpected", entryKind: "nested-repository" });
    }),
  );

  it.effect(
    "applies R-28 mode under an owner-masking umask 0227 for .agents/skills and refuses unwriteable new parents before creating them",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;

        // Prepare fixtures before setting owner-masking umask so temp directories remain writable.
        const leafFixture = yield* fixture("missing");
        NodeFS.mkdirSync(leafFixture.agents, 0o750);
        NodeFS.chmodSync(leafFixture.agents, 0o750);
        const existingAgents = leafFixture.setupProof().parents[0]!.identity;

        const agentsFixture = yield* fixture("missing");

        const claudeFixture = yield* fixture("present");
        const presentParents: Tree.SetupImage = [
          claudeFixture.setupProof().parents[0]!.identity,
          claudeFixture.setupProof().parents[1]!.identity,
        ];

        const unreadableLeafFixture = yield* fixture("missing");
        NodeFS.mkdirSync(unreadableLeafFixture.agents, 0o750);
        NodeFS.chmodSync(unreadableLeafFixture.agents, 0o750);
        const unreadableAgents = unreadableLeafFixture.setupProof().parents[0]!.identity;

        const previousUmask = yield* Effect.acquireRelease(
          Effect.sync(() => process.umask(0o227)),
          (restored) =>
            Effect.sync(() => {
              process.umask(restored);
            }),
        );
        expect(previousUmask).toBeTypeOf("number");

        // 1. Existing writable .agents + missing .agents/skills under actual umask 0227 succeeds with 0550.
        const leafCreated = yield* onTree((tree) =>
          tree.createSetupParent(leafFixture.setupProof(), [existingAgents, null]),
        ).pipe(Effect.provide(Tree.layer), Effect.provideService(Tree.SkillCopyMask, 0o227));
        expect(leafCreated[1]).not.toBeNull();
        expect(NodeFS.lstatSync(leafFixture.parent).mode & 0o777).toBe(0o550);

        // 2. Creating .agents under umask 0227 refuses conflict BEFORE mkdirat (next step needs owner write).
        const agentsError = yield* Effect.flip(
          onTree((tree) => tree.createSetupParent(agentsFixture.setupProof(), [null, null])).pipe(
            Effect.provide(Tree.layer),
            Effect.provideService(Tree.SkillCopyMask, 0o227),
          ),
        );
        expect(agentsError.reason).toBe("conflict");
        expect(diskImage(agentsFixture.agents)).toBeNull();

        // 3. Creating .claude under umask 0227 refuses conflict BEFORE mkdirat (next step needs owner write).
        const claudeError = yield* Effect.flip(
          onTree((tree) =>
            tree.createSetupClaudeParent(claudeFixture.setupProof(), presentParents),
          ).pipe(Effect.provide(Tree.layer), Effect.provideService(Tree.SkillCopyMask, 0o227)),
        );
        expect(claudeError.reason).toBe("conflict");
        expect(diskImage(claudeFixture.path.join(claudeFixture.root, ".claude"))).toBeNull();

        // 4. Mask clearing owner read/exec (0627 -> 0150) refuses .agents/skills BEFORE mkdirat.
        const unreadableError = yield* Effect.flip(
          onTree((tree) =>
            tree.createSetupParent(unreadableLeafFixture.setupProof(), [unreadableAgents, null]),
          ).pipe(Effect.provide(Tree.layer), Effect.provideService(Tree.SkillCopyMask, 0o627)),
        );
        expect(unreadableError.reason).toBe("conflict");
        expect(diskImage(unreadableLeafFixture.parent)).toBeNull();
      }),
  );

  it.effect(
    "observeSetup stops enumerating parent directory entries on the first sibling when the fixed child is absent",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture("missing");
        const claudePath = fx.path.join(fx.root, ".claude");
        NodeFS.mkdirSync(fx.agents);
        NodeFS.mkdirSync(claudePath);
        for (let index = 0; index < 50; index += 1) {
          const fileName = `sibling-${String(index).padStart(2, "0")}.txt`;
          NodeFS.writeFileSync(fx.path.join(fx.agents, fileName), "x");
          NodeFS.writeFileSync(fx.path.join(claudePath, fileName), "x");
        }

        const countsByDir = new Map<string, number>();
        const load: typeof openSkillTreeNative = (...args) => {
          const library = openSkillTreeNative(...args);
          const fdNames = new Map<number, string>();
          return {
            ...library,
            native: {
              ...library.native,
              openDirectory(parentFd, name) {
                const opened = library.native.openDirectory(parentFd, name);
                fdNames.set(opened, name);
                return opened;
              },
              close(fd) {
                fdNames.delete(fd);
                library.native.close(fd);
              },
              *names(fd) {
                const dirName = fdNames.get(fd) ?? "unknown";
                for (const entry of library.native.names(fd)) {
                  countsByDir.set(dirName, (countsByDir.get(dirName) ?? 0) + 1);
                  yield entry;
                }
              },
            },
          };
        };

        const observed = yield* onTree((tree) =>
          tree.observeSetup(fx.setupProof(), { includeClaude: true }),
        ).pipe(Effect.provide(Tree.layer), Effect.provideService(Tree.LoadSkillTreeNative, load));

        expect(observed.agents).toMatchObject({
          kind: "directory",
          empty: false,
          hasOtherEntries: true,
        });
        expect(observed.agentsSkills).toEqual({ kind: "absent" });
        expect(observed.claude).toMatchObject({
          kind: "directory",
          empty: false,
          hasOtherEntries: true,
        });
        expect(observed.claudeSkills).toEqual({ kind: "absent" });
        expect(countsByDir.get(".agents")).toBe(1);
        expect(countsByDir.get(".claude")).toBe(1);

        // When skills IS present alongside siblings, enumeration still stops at the first other entry.
        countsByDir.clear();
        NodeFS.symlinkSync("../.agents/skills", fx.path.join(claudePath, "skills"));
        const withAlias = yield* onTree((tree) =>
          tree.observeSetup(fx.setupProof(), { includeClaude: true }),
        ).pipe(Effect.provide(Tree.layer), Effect.provideService(Tree.LoadSkillTreeNative, load));
        expect(withAlias.claude).toMatchObject({
          kind: "directory",
          empty: false,
          hasOtherEntries: true,
        });
        expect(withAlias.claudeSkills).toMatchObject({
          kind: "link",
          target: "../.agents/skills",
        });
        expect(countsByDir.get(".claude") ?? 0).toBeLessThanOrEqual(2);
      }),
  );

  it.effect(
    "refuses publishCopy when a case-folded sibling already exists or races in before renameAt (R-70)",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture();
        const proof = fx.proof("example");
        const parentIdentity = proof.parent.identity;

        const runWithRace = (
          injectOnCall: number,
          expectedReason: "conflict" | "repair-required",
        ) =>
          Effect.gen(function* () {
            let parentNamesCalls = 0;
            let renameCalls = 0;
            const load: typeof openSkillTreeNative = (...args) => {
              const library = openSkillTreeNative(...args);
              return {
                ...library,
                native: {
                  ...library.native,
                  *names(fd) {
                    const stat = library.native.stat(fd);
                    const isParent =
                      stat.dev === parentIdentity.dev && stat.ino === parentIdentity.ino;
                    if (isParent) {
                      parentNamesCalls += 1;
                      if (parentNamesCalls >= injectOnCall) {
                        yield "Example";
                      }
                    }
                    yield* library.native.names(fd);
                  },
                  rename(...renameArgs) {
                    renameCalls += 1;
                    return library.native.rename(...renameArgs);
                  },
                },
              };
            };

            const err = yield* Effect.flip(
              onTree((tree) => tree.publishCopy(proof, absent, opId, copy)).pipe(
                Effect.provide(Tree.layer),
                Effect.provideService(Tree.LoadSkillTreeNative, load),
              ),
            );
            expect(err.reason).toBe(expectedReason);
            expect(renameCalls).toBe(0);
            expect(parentNamesCalls).toBeGreaterThanOrEqual(injectOnCall);
          });

        // 1. Folded sibling already present before staging -> conflicts before staging or rename.
        yield* runWithRace(1, "conflict");
        // 2. Folded sibling races in after staging and immediately before renameAt -> repair-required (stage left on disk) without calling rename.
        const stagePath = fx.path.join(fx.root, `.t3-skill-stage-${opId}`);
        if (NodeFS.existsSync(stagePath)) {
          NodeFS.rmSync(stagePath, { recursive: true, force: true });
        }
        yield* runWithRace(2, "repair-required");
        if (NodeFS.existsSync(stagePath)) {
          NodeFS.rmSync(stagePath, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "captureTree checks expected preimage, sourceDefinition, directory kind, and returns typed too-large over cap",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture();
        const tree = yield* Tree.SkillMutationTree;

        // Absent leaf conflicts.
        expect((yield* Effect.flip(tree.captureTree(fx.proof()))).reason).toBe("conflict");

        makeTree(fx);
        const proof = fx.proof();
        const image = yield* treeImage(proof);

        // Matching expected preimage succeeds.
        const captured = yield* tree.captureTree(proof, { expected: image });
        expect(captured.kind).toBe("captured");

        // Mismatched expected digest conflicts.
        expect(
          (yield* Effect.flip(
            tree.captureTree(proof, {
              expected: { identity: image.identity, digest: sha256Digest("wrong") },
            }),
          )).reason,
        ).toBe("conflict");

        // Mismatched sourceDefinition inode conflicts.
        const skillFile = image.entries.find((item) => item.path === "SKILL.md")!;
        const wrongDefProof: ProvedTarget = {
          ...proof,
          sourceDefinition: {
            name: "SKILL.md",
            identity: { dev: skillFile.dev, ino: skillFile.ino + 1n },
          },
        };
        expect((yield* Effect.flip(tree.captureTree(wrongDefProof))).reason).toBe("conflict");

        // Over maxArchiveBytes returns typed too-large.
        const tooLarge = yield* tree.captureTree(proof, { maxArchiveBytes: 35 });
        expect(tooLarge).toMatchObject({
          kind: "too-large",
          limitBytes: 35,
          path: "SKILL.md",
        });
      }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect(
    "capture preserves fault alignment and closes descriptors across short directory-read batches",
    () =>
      Effect.andThen(
        verifyActionFaultPrefix("capture", { splitFaultDirectoryBatches: true }),
        verifyActionFaultPrefix("capture", { splitMonitorDirectoryBatches: true }),
      ),
  );

  it.effect(
    "publishArchive round-trips captured trees with empty directories, read-only entries, exact masked modes, and stable archive digest",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture();
        const tree = yield* Tree.SkillMutationTree;

        const sourceDir = fx.path.join(fx.parent, "original");
        const readonlyDir = fx.path.join(sourceDir, "readonly");
        const restoredReadonlyDir = fx.path.join(fx.parent, "restored", "readonly");
        NodeFS.mkdirSync(sourceDir, { mode: 0o755 });
        NodeFS.writeFileSync(fx.path.join(sourceDir, "SKILL.md"), "# Original\n");
        NodeFS.chmodSync(fx.path.join(sourceDir, "SKILL.md"), 0o640);
        NodeFS.mkdirSync(fx.path.join(sourceDir, "bin"), { mode: 0o755 });
        NodeFS.writeFileSync(fx.path.join(sourceDir, "bin", "tool"), "#!/bin/sh\n");
        NodeFS.chmodSync(fx.path.join(sourceDir, "bin", "tool"), 0o755);
        NodeFS.chmodSync(fx.path.join(sourceDir, "bin"), 0o755);
        NodeFS.mkdirSync(fx.path.join(sourceDir, "empty"), { mode: 0o700 });
        NodeFS.chmodSync(fx.path.join(sourceDir, "empty"), 0o700);
        NodeFS.mkdirSync(fx.path.join(sourceDir, "notes"), { mode: 0o755 });
        NodeFS.writeFileSync(fx.path.join(sourceDir, "notes", "café.txt"), "");
        NodeFS.chmodSync(fx.path.join(sourceDir, "notes", "café.txt"), 0o600);
        NodeFS.mkdirSync(readonlyDir, { mode: 0o755 });
        NodeFS.writeFileSync(fx.path.join(readonlyDir, "locked.bin"), Buffer.from([0, 1, 255]));
        NodeFS.chmodSync(fx.path.join(readonlyDir, "locked.bin"), 0o400);
        NodeFS.chmodSync(readonlyDir, 0o500);
        NodeFS.chmodSync(sourceDir, 0o750);

        const emptyOrigin = fx.path.join(fx.parent, "empty-origin");
        NodeFS.mkdirSync(emptyOrigin, { mode: 0o755 });
        NodeFS.chmodSync(emptyOrigin, 0o700);

        try {
          const captured = yield* tree.captureTree(fx.proof("original"));
          expect(captured.kind).toBe("captured");
          if (captured.kind !== "captured") return;

          const published = yield* tree.publishArchive(
            fx.proof("restored"),
            absent,
            opId,
            captured.archive.bytes,
          );
          expect(published.descriptorDigest).toBe(captured.image.descriptorDigest);
          expect(
            published.entries.map((entry) => [
              entry.path,
              entry.kind,
              entry.mode & 0o777,
              entry.size,
              entry.sha256,
            ]),
          ).toEqual(
            captured.image.entries.map((entry) => [
              entry.path,
              entry.kind,
              entry.mode & 0o777,
              entry.size,
              entry.sha256,
            ]),
          );
          // Files carry zero special bits after archive publication.
          for (const entry of published.entries) {
            if (entry.kind === "file") {
              expect(entry.mode & ~0o777).toBe(0);
            }
          }

          // Capturing the published tree again produces a byte-identical archive and identical digest.
          const recaptured = yield* tree.captureTree(fx.proof("restored"));
          expect(recaptured.kind).toBe("captured");
          if (recaptured.kind !== "captured") return;
          expect(recaptured.archive.sha256).toBe(captured.archive.sha256);
          expect(recaptured.archive.bytes).toEqual(captured.archive.bytes);

          // Empty root directory round-trips cleanly.
          const emptyCaptured = yield* tree.captureTree(fx.proof("empty-origin"));
          expect(emptyCaptured.kind).toBe("captured");
          if (emptyCaptured.kind !== "captured") return;
          const emptyPublished = yield* tree.publishArchive(
            fx.proof("empty-restored"),
            absent,
            opId,
            emptyCaptured.archive.bytes,
          );
          expect(emptyPublished.entries).toHaveLength(1);
          expect(emptyPublished.entries[0]!.mode & 0o777).toBe(0o700);
        } finally {
          for (const dir of [readonlyDir, restoredReadonlyDir]) {
            if (NodeFS.existsSync(dir)) NodeFS.chmodSync(dir, 0o700);
          }
        }
      }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect(
    "publishArchive round-trips deep (depth 16) and wide (8705 entries) trees at existing bounds",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture();
        const tree = yield* Tree.SkillMutationTree;

        const deepOrigin = fx.path.join(fx.parent, "deep-origin");
        const deepest = fx.path.join(
          deepOrigin,
          ...Array.from({ length: limits.maxDepth }, () => "d"),
        );
        NodeFS.mkdirSync(deepest, { recursive: true });
        NodeFS.writeFileSync(fx.path.join(deepest, "leaf.txt"), "deep-bytes");
        const deepCaptured = yield* tree.captureTree(fx.proof("deep-origin"));
        expect(deepCaptured.kind).toBe("captured");
        if (deepCaptured.kind !== "captured") return;
        const deepPublished = yield* tree.publishArchive(
          fx.proof("deep-restored"),
          absent,
          opId,
          deepCaptured.archive.bytes,
        );
        expect(deepPublished.descriptorDigest).toBe(deepCaptured.image.descriptorDigest);
        expect(deepPublished.entries).toHaveLength(limits.maxDepth + 2);

        const wideOrigin = fx.path.join(fx.parent, "wide-origin");
        NodeFS.mkdirSync(wideOrigin);
        for (let index = 0; index < SKILL_TREE_ARCHIVE_MAX_ENTRIES - 1; index += 1) {
          NodeFS.mkdirSync(fx.path.join(wideOrigin, `d${index}`));
        }
        const wideCaptured = yield* tree.captureTree(fx.proof("wide-origin"));
        expect(wideCaptured.kind).toBe("captured");
        if (wideCaptured.kind !== "captured") return;
        const widePublished = yield* tree.publishArchive(
          fx.proof("wide-restored"),
          absent,
          opId,
          wideCaptured.archive.bytes,
        );
        expect(widePublished.entries).toHaveLength(SKILL_TREE_ARCHIVE_MAX_ENTRIES);
      }).pipe(Effect.provide(Tree.layer)),
  );

  it.effect(
    "publishArchive strips captured special mode bits and preserves only inherited Linux directory SGID",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const platform = yield* HostProcess.Platform;
        const fx = yield* fixture();

        // Capture a tree whose observed stats report setuid/setgid/sticky bits.
        const origin = fx.path.join(fx.parent, "special-origin");
        NodeFS.mkdirSync(origin, { mode: 0o755 });
        NodeFS.chmodSync(origin, 0o1750);
        NodeFS.mkdirSync(fx.path.join(origin, "sub"), { mode: 0o755 });
        NodeFS.chmodSync(fx.path.join(origin, "sub"), 0o1755);
        NodeFS.writeFileSync(fx.path.join(origin, "SKILL.md"), "body");
        NodeFS.chmodSync(fx.path.join(origin, "SKILL.md"), 0o1640);
        NodeFS.writeFileSync(fx.path.join(origin, "sub", "tool"), "run");
        NodeFS.chmodSync(fx.path.join(origin, "sub", "tool"), 0o1755);

        const specialBitCaptureLoad: typeof openSkillTreeNative = (...args) => {
          const library = openSkillTreeNative(...args);
          const injectBits = <T extends { readonly kind: string; readonly mode: number }>(
            s: T,
          ): T =>
            s.kind === "file"
              ? { ...s, mode: s.mode | 0o7000 }
              : s.kind === "directory"
                ? { ...s, mode: s.mode | 0o3000 }
                : s;
          return {
            ...library,
            native: {
              ...library.native,
              stat(fd) {
                return injectBits(library.native.stat(fd));
              },
              statAt(fd, name) {
                const stat = library.native.statAt(fd, name);
                return stat === null ? null : injectBits(stat);
              },
            },
          };
        };

        const captured = yield* onTree((tree) => tree.captureTree(fx.proof("special-origin"))).pipe(
          Effect.provide(Tree.layer),
          Effect.provideService(Tree.LoadSkillTreeNative, specialBitCaptureLoad),
        );
        expect(captured.kind).toBe("captured");
        if (captured.kind !== "captured") return;

        // Publish into a normal (non-SGID) checkout: zero setuid, setgid, or sticky bits remain.
        const normalPublished = yield* onTree((tree) =>
          tree.publishArchive(fx.proof("normal-restored"), absent, opId, captured.archive.bytes),
        ).pipe(Effect.provide(Tree.layer));
        for (const entry of normalPublished.entries) {
          expect(entry.mode & 0o7000).toBe(0);
        }
        expect(normalPublished.entries.map((entry) => [entry.path, entry.mode & 0o777])).toEqual([
          ["", 0o750],
          ["SKILL.md", 0o640],
          ["sub", 0o755],
          ["sub/tool", 0o755],
        ]);

        // Publish into an SGID checkout: directories inherit 0o2000; files NEVER get setuid/setgid/sticky.
        if (platform === "linux") {
          const sgidFx = yield* fixture("missing");
          NodeFS.chmodSync(sgidFx.root, 0o2775);
          const sgidPublished = yield* onTree((tree) =>
            Effect.gen(function* () {
              const first = yield* tree.createSetupParent(sgidFx.setupProof(), [null, null]);
              yield* tree.createSetupParent(sgidFx.setupProof(), first);
              return yield* tree.publishArchive(
                sgidFx.proof("sgid-restored"),
                absent,
                opId,
                captured.archive.bytes,
              );
            }),
          ).pipe(Effect.provide(Tree.layer));
          expect(
            sgidPublished.entries.map((entry) => [entry.path, entry.kind, entry.mode & 0o7777]),
          ).toEqual([
            ["", "directory", 0o2750],
            ["SKILL.md", "file", 0o640],
            ["sub", "directory", 0o2755],
            ["sub/tool", "file", 0o755],
          ]);
        } else {
          // On Darwin, simulate Linux directory SGID inheritance through native stat/chmod interception.
          const chmodModes: Array<number> = [];
          const sgidLoad: typeof openSkillTreeNative = (...args) => {
            const library = openSkillTreeNative(...args);
            const sgidDirInos = new Set<bigint>();
            return {
              ...library,
              native: {
                ...library.native,
                mkdir(fd, name) {
                  library.native.mkdir(fd, name);
                  const created = library.native.statAt(fd, name);
                  if (created !== null) {
                    sgidDirInos.add(created.ino);
                  }
                },
                stat(fd) {
                  const stat = library.native.stat(fd);
                  return stat.kind === "directory" && sgidDirInos.has(stat.ino)
                    ? { ...stat, mode: stat.mode | 0o2000 }
                    : stat;
                },
                statAt(fd, name) {
                  const stat = library.native.statAt(fd, name);
                  return stat !== null && stat.kind === "directory" && sgidDirInos.has(stat.ino)
                    ? { ...stat, mode: stat.mode | 0o2000 }
                    : stat;
                },
                chmod(fd, mode) {
                  chmodModes.push(mode);
                  library.native.chmod(fd, mode & 0o777);
                },
              },
            };
          };
          const sgidPublished = yield* onTree((tree) =>
            tree.publishArchive(fx.proof("sgid-restored"), absent, opId, captured.archive.bytes),
          ).pipe(
            Effect.provide(Tree.layer),
            Effect.provideService(Tree.LoadSkillTreeNative, sgidLoad),
          );
          expect(
            sgidPublished.entries.map((entry) => [entry.path, entry.kind, entry.mode & 0o7777]),
          ).toEqual([
            ["", "directory", 0o2750],
            ["SKILL.md", "file", 0o640],
            ["sub", "directory", 0o2755],
            ["sub/tool", "file", 0o755],
          ]);
          // Directories received inherited 0o2000 | maskedMode; files received maskedMode only.
          expect(chmodModes).toContain(0o2750);
          expect(chmodModes).toContain(0o2755);
          expect(chmodModes).toContain(0o640);
          expect(chmodModes).toContain(0o755);
          expect(chmodModes.every((mode) => (mode & 0o5000) === 0)).toBe(true);
        }
      }),
  );

  it.effect(
    "publishArchive refuses malformed archives, occupied leaves, folded siblings, and swapped stage names",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture();

        // 1. Malformed archives (bad magic, trailing bytes, patched setuid bit) are refused BEFORE staging.
        const trailingBytes = new Uint8Array(sampleArchive.bytes.byteLength + 1);
        trailingBytes.set(sampleArchive.bytes, 0);
        const setuidPatched = new Uint8Array(sampleArchive.bytes);
        // First record (root) mode sits at header(20) + offset 2..3 (uint16 BE).
        setuidPatched[22] = (0o4750 >> 8) & 0xff;
        setuidPatched[23] = 0o4750 & 0xff;
        for (const badArchive of [new Uint8Array([0, 1, 2, 3]), trailingBytes, setuidPatched]) {
          const err = yield* Effect.flip(
            onTree((tree) => tree.publishArchive(fx.proof(), absent, opId, badArchive)).pipe(
              Effect.provide(Tree.layer),
            ),
          );
          expect(err.reason).toBe("conflict");
          expect(NodeFS.readdirSync(fx.root)).toEqual([".agents"]);
          expect(NodeFS.readdirSync(fx.parent)).toEqual([]);
        }

        // 2. Occupied leaf (file, directory, symlink) is refused before staging and preserved.
        for (const kind of ["file", "directory", "link"] as const) {
          const occupiedFx = yield* fixture();
          if (kind === "file") NodeFS.writeFileSync(occupiedFx.location, "person");
          else if (kind === "directory") NodeFS.mkdirSync(occupiedFx.location);
          else NodeFS.symlinkSync(occupiedFx.materialized, occupiedFx.location);
          const before = diskImage(occupiedFx.root);
          const err = yield* Effect.flip(
            onTree((tree) =>
              tree.publishArchive(occupiedFx.proof(), absent, opId, sampleArchive.bytes),
            ).pipe(Effect.provide(Tree.layer)),
          );
          expect(err.reason).toBe("conflict");
          expect(diskImage(occupiedFx.root)).toEqual(before);
        }

        // 3. Folded sibling (R-70): pre-stage refuses with conflict; racing in before rename refuses with repair-required and 0 renames.
        const foldedFx = yield* fixture();
        const foldedProof = foldedFx.proof("example");
        const parentId = foldedProof.parent.identity;
        for (const [injectOnCall, expectedReason] of [
          [1, "conflict"],
          [2, "repair-required"],
        ] as const) {
          let parentNamesCalls = 0;
          let renameCalls = 0;
          const load: typeof openSkillTreeNative = (...args) => {
            const library = openSkillTreeNative(...args);
            return {
              ...library,
              native: {
                ...library.native,
                *names(fd) {
                  const stat = library.native.stat(fd);
                  if (stat.dev === parentId.dev && stat.ino === parentId.ino) {
                    parentNamesCalls += 1;
                    if (parentNamesCalls >= injectOnCall) {
                      yield "Example";
                    }
                  }
                  yield* library.native.names(fd);
                },
                rename(...renameArgs) {
                  renameCalls += 1;
                  return library.native.rename(...renameArgs);
                },
              },
            };
          };
          const err = yield* Effect.flip(
            onTree((t) => t.publishArchive(foldedProof, absent, opId, sampleArchive.bytes)).pipe(
              Effect.provide(Tree.layer),
              Effect.provideService(Tree.LoadSkillTreeNative, load),
            ),
          );
          expect(err.reason).toBe(expectedReason);
          expect(renameCalls).toBe(0);
          const stagePath = foldedFx.path.join(foldedFx.root, stage);
          if (NodeFS.existsSync(stagePath)) {
            NodeFS.rmSync(stagePath, { recursive: true, force: true });
          }
        }

        // 4. R-78: folded scan precedes final stage identity/mode check immediately before rename,
        // and swapping the stage name before rename refuses with repair-required and 0 renames.
        const orderFx = yield* fixture();
        let afterFinalChmod = false;
        const postChmodCalls: Array<string> = [];
        const orderLoad: typeof openSkillTreeNative = (...args) => {
          const library = openSkillTreeNative(...args);
          return {
            ...library,
            native: {
              ...library.native,
              chmod(fd, mode) {
                if ((mode & 0o777) === 0o750) {
                  afterFinalChmod = true;
                  postChmodCalls.length = 0;
                }
                library.native.chmod(fd, mode);
              },
              names(fd, options) {
                if (afterFinalChmod) postChmodCalls.push("scan");
                return library.native.names(fd, options);
              },
              statAt(fd, name) {
                if (afterFinalChmod && name === stage) postChmodCalls.push("stat-stage");
                return library.native.statAt(fd, name);
              },
              rename(sourceFd, sourceName, destinationFd, destinationName, mode) {
                if (afterFinalChmod && sourceName === stage) postChmodCalls.push("rename");
                return library.native.rename(
                  sourceFd,
                  sourceName,
                  destinationFd,
                  destinationName,
                  mode,
                );
              },
            },
          };
        };
        yield* onTree((t) =>
          t.publishArchive(orderFx.proof(), absent, opId, sampleArchive.bytes),
        ).pipe(
          Effect.provide(Tree.layer),
          Effect.provideService(Tree.LoadSkillTreeNative, orderLoad),
        );
        expect(postChmodCalls.slice(0, 3)).toEqual(["scan", "stat-stage", "rename"]);

        const swapFx = yield* fixture();
        let swappedStage = false;
        let swapRenameCalls = 0;
        const swapLoad: typeof openSkillTreeNative = (...args) => {
          const library = openSkillTreeNative(...args);
          return {
            ...library,
            native: {
              ...library.native,
              chmod(fd, mode) {
                library.native.chmod(fd, mode);
                if (!swappedStage && (mode & 0o777) === 0o750) {
                  swappedStage = true;
                  const stagePath = swapFx.path.join(swapFx.root, stage);
                  NodeFS.renameSync(stagePath, swapFx.path.join(swapFx.temp, "real-stage"));
                  NodeFS.mkdirSync(stagePath, { mode: 0o750 });
                  NodeFS.chmodSync(stagePath, 0o750);
                }
              },
              rename(...renameArgs) {
                swapRenameCalls += 1;
                return library.native.rename(...renameArgs);
              },
            },
          };
        };
        const swapErr = yield* Effect.flip(
          onTree((t) => t.publishArchive(swapFx.proof(), absent, opId, sampleArchive.bytes)).pipe(
            Effect.provide(Tree.layer),
            Effect.provideService(Tree.LoadSkillTreeNative, swapLoad),
          ),
        );
        expect(swappedStage).toBe(true);
        expect(swapErr.reason).toBe("repair-required");
        expect(swapRenameCalls).toBe(0);
        expect(diskImage(swapFx.location)).toBeNull();
      }),
  );

  it.effect(
    "publish-archive preserves fault alignment and closes descriptors across short directory-read batches",
    () =>
      Effect.andThen(
        verifyActionFaultPrefix("publish-archive", { splitFaultDirectoryBatches: true }),
        verifyActionFaultPrefix("publish-archive", { splitMonitorDirectoryBatches: true }),
      ),
  );

  it.effect.each([
    { label: "case: Notes beside notes", firstPath: "Notes", secondPath: "notes" },
    {
      label: "NFC beside NFD: caf\\u00e9 vs cafe\\u0301",
      firstPath: "cafe\u0301",
      secondPath: "caf\u00e9",
    },
  ] as const)(
    "publishArchive refuses crafted archive with folded siblings ($label) before staging (R-81)",
    ({ firstPath, secondPath }) =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const fx = yield* fixture();
        const records = [
          { kind: 1, mode: 0o750, path: "", payload: new Uint8Array(0) },
          { kind: 2, mode: 0o640, path: firstPath, payload: Uint8Array.of(1) },
          { kind: 2, mode: 0o640, path: secondPath, payload: Uint8Array.of(2) },
        ];
        const parts: Array<Buffer> = [];
        for (const rec of records) {
          const pathBuf = Buffer.from(rec.path, "utf8");
          const header = Buffer.alloc(10);
          header.writeUInt8(rec.kind, 0);
          header.writeUInt8(0, 1);
          header.writeUInt16BE(rec.mode, 2);
          header.writeUInt16BE(pathBuf.byteLength, 4);
          header.writeUInt32BE(rec.payload.byteLength, 6);
          parts.push(header, pathBuf, Buffer.from(rec.payload));
        }
        const body = Buffer.concat(parts);
        const fileHeader = Buffer.alloc(20);
        Buffer.from("T3SKARC\0", "ascii").copy(fileHeader, 0);
        fileHeader.writeUInt16BE(1, 8);
        fileHeader.writeUInt16BE(0, 10);
        fileHeader.writeUInt32BE(records.length, 12);
        fileHeader.writeUInt32BE(20 + body.byteLength, 16);
        const crafted = new Uint8Array(Buffer.concat([fileHeader, body]));

        const err = yield* Effect.flip(
          onTree((tree) => tree.publishArchive(fx.proof(), absent, opId, crafted)).pipe(
            Effect.provide(Tree.layer),
          ),
        );
        expect({
          reason: err.reason,
          stage: NodeFS.existsSync(fx.path.join(fx.root, stage)),
          leaf: NodeFS.existsSync(fx.location),
        }).toEqual({ reason: "conflict", stage: false, leaf: false });
      }),
  );

  it.effect(
    "publishArchive takes inherited directory SGID at creation and rejects SGID bits added afterward (P3-3)",
    () =>
      Effect.gen(function* () {
        if (!(yield* isPosix)) return;
        const encoded = encodeSkillTreeArchive([
          { kind: "directory", path: "", mode: 0o750 },
          { kind: "directory", path: "sub", mode: 0o755 },
          { kind: "file", path: "sub/tool", mode: 0o755, bytes: Buffer.from("run") },
        ]);
        expect(encoded.ok).toBe(true);
        if (!encoded.ok) return;

        // 1. Tampering SGID onto a child directory while writing its children is NOT copied into
        //    its final chmod; if the tampered bit remains visible at observation, staging fails closed.
        const childFx = yield* fixture();
        let subIno: bigint | null = null;
        let childTampered = false;
        const childChmodModes: Array<number> = [];
        let childRenames = 0;
        const childTamperLoad: typeof openSkillTreeNative = (...args) => {
          const library = openSkillTreeNative(...args);
          const maybeInject = <T extends { readonly ino: bigint; readonly mode: number }>(
            s: T,
          ): T =>
            childTampered && subIno !== null && s.ino === subIno
              ? { ...s, mode: s.mode | 0o2000 }
              : s;
          return {
            ...library,
            native: {
              ...library.native,
              mkdir(fd, name) {
                library.native.mkdir(fd, name);
                if (name === "sub") {
                  subIno = library.native.statAt(fd, name)?.ino ?? null;
                }
              },
              create(fd, name, mode) {
                if (name === "tool") {
                  childTampered = true;
                }
                return library.native.create(fd, name, mode);
              },
              stat(fd) {
                return maybeInject(library.native.stat(fd));
              },
              statAt(fd, name) {
                const s = library.native.statAt(fd, name);
                return s === null ? null : maybeInject(s);
              },
              chmod(fd, mode) {
                if (subIno !== null && library.native.stat(fd).ino === subIno) {
                  childChmodModes.push(mode);
                }
                library.native.chmod(fd, mode & 0o777);
              },
              rename(...renameArgs) {
                childRenames += 1;
                return library.native.rename(...renameArgs);
              },
            },
          };
        };
        const childErr = yield* Effect.flip(
          onTree((tree) =>
            tree.publishArchive(childFx.proof(), absent, opId, encoded.archive.bytes),
          ).pipe(
            Effect.provide(Tree.layer),
            Effect.provideService(Tree.LoadSkillTreeNative, childTamperLoad),
          ),
        );
        expect(childTampered).toBe(true);
        expect(childChmodModes).toEqual([0o755]);
        expect(childErr.reason).toBe("repair-required");
        expect(childRenames).toBe(0);
        expect(diskImage(childFx.location)).toBeNull();

        // 2. Tampering SGID onto the stage root after creation (before staged observation) is NOT
        //    accepted as inherited and fails before final chmod or rename.
        const rootFx = yield* fixture();
        let stageIno: bigint | null = null;
        let rootTampered = false;
        const rootChmodModes: Array<number> = [];
        let rootRenames = 0;
        const rootTamperLoad: typeof openSkillTreeNative = (...args) => {
          const library = openSkillTreeNative(...args);
          const maybeInject = <T extends { readonly ino: bigint; readonly mode: number }>(
            s: T,
          ): T =>
            rootTampered && stageIno !== null && s.ino === stageIno
              ? { ...s, mode: s.mode | 0o2000 }
              : s;
          return {
            ...library,
            native: {
              ...library.native,
              mkdir(fd, name) {
                library.native.mkdir(fd, name);
                if (name === stage) {
                  stageIno = library.native.statAt(fd, name)?.ino ?? null;
                }
              },
              create(fd, name, mode) {
                if (name === "tool") {
                  rootTampered = true;
                }
                return library.native.create(fd, name, mode);
              },
              stat(fd) {
                return maybeInject(library.native.stat(fd));
              },
              statAt(fd, name) {
                const s = library.native.statAt(fd, name);
                return s === null ? null : maybeInject(s);
              },
              chmod(fd, mode) {
                if (stageIno !== null && library.native.stat(fd).ino === stageIno) {
                  rootChmodModes.push(mode);
                }
                library.native.chmod(fd, mode & 0o777);
              },
              rename(...renameArgs) {
                rootRenames += 1;
                return library.native.rename(...renameArgs);
              },
            },
          };
        };
        const rootErr = yield* Effect.flip(
          onTree((tree) =>
            tree.publishArchive(rootFx.proof(), absent, opId, encoded.archive.bytes),
          ).pipe(
            Effect.provide(Tree.layer),
            Effect.provideService(Tree.LoadSkillTreeNative, rootTamperLoad),
          ),
        );
        expect(rootTampered).toBe(true);
        expect(rootErr.reason).toBe("repair-required");
        expect(rootChmodModes).toEqual([]);
        expect(rootRenames).toBe(0);
        expect(diskImage(rootFx.location)).toBeNull();
      }),
  );
});

it.live("classifies a hard-linked symlink as other", () =>
  Effect.gen(function* () {
    if (!(yield* isPosix)) return;
    const fx = yield* fixture();
    NodeFS.symlinkSync(fx.materialized, fx.location);
    NodeChildProcess.execFileSync("/bin/ln", ["-P", fx.location, fx.path.join(fx.temp, "extra")], {
      stdio: "ignore",
    });
    expect(NodeFS.lstatSync(fx.location).nlink).toBe(2);
    const tree = yield* Tree.SkillMutationTree;
    expect(yield* tree.observeLink(fx.proof())).toEqual({ kind: "other" });
  }).pipe(Effect.provide(Tree.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);
