import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Skills from "./skillOperations.ts";

import {
  SkillOperationId,
  SkillOperationRequestId,
  SkillOperationReviewId,
  SkillOperationTargetOutcome,
  SkillPlacementId,
  skillOperationClass,
  type SkillOperationClass,
  type SkillOperationKind,
} from "./skillOperations.ts";

it("assigns every reviewed operation to its write-scope class", () => {
  const expected = {
    "install-link": "filesystem",
    "install-copy": "filesystem",
    update: "filesystem",
    unlink: "filesystem",
    relink: "filesystem",
    forget: "filesystem",
    "remove-copy": "filesystem",
    setup: "filesystem",
    "add-to-library": "library",
    move: "filesystem",
    "move-into-library": "filesystem-and-library",
    "remove-local-revision": "library",
    "apply-migration": "filesystem",
  } satisfies Record<SkillOperationKind, SkillOperationClass>;
  for (const kind of Object.keys(expected) as SkillOperationKind[]) {
    assert.equal(skillOperationClass(kind), expected[kind]);
  }
});

it("bounds opaque IDs, request keys and target outcomes", () => {
  for (const schema of [SkillOperationId, SkillOperationReviewId, SkillPlacementId]) {
    const valid = Schema.is(schema);
    assert.isTrue(valid("a1".repeat(16)));
    assert.isFalse(valid("a".repeat(31)));
    assert.isFalse(valid("A".repeat(32)));
    assert.isFalse(valid("../" + "a".repeat(29)));
  }
  const validRequest = Schema.is(SkillOperationRequestId);
  assert.isTrue(validRequest("request_1:retry"));
  assert.isFalse(validRequest(""));
  assert.isFalse(validRequest("x".repeat(129)));
  const validOutcome = Schema.is(SkillOperationTargetOutcome);
  assert.isTrue(validOutcome({ targetIdentity: "repo:checkout:skill", status: "partial" }));
  assert.isFalse(validOutcome({ targetIdentity: "x".repeat(1025), status: "applied" }));
  assert.isFalse(validOutcome({ targetIdentity: "repo", status: "pending" }));
});

const opId = "a".repeat(32);
const targetIdentity = "skill:v1:" + "b".repeat(64);
const source = { packageId: "pkg", revisionId: "sha256:" + "b".repeat(64), componentId: "skill" };
const environment = { kind: "environment" };
const registered = { kind: "registered", projectId: "project" };
const checkout = { kind: "checkout", projectId: "project", threadId: "thread" };
const sourceWitness = { snapshotId: opId, copyId: opId, aliasId: opId, checkoutIntent: checkout };

const actions = [
  { kind: "install-copy", source, destination: checkout, leaf: "my-skill" },
  { kind: "install-link", source, destination: environment, leaf: "my-skill" },
  { kind: "update", mode: "copy", placementId: opId, source, sourceWitness, overwriteEdited: true },
  { kind: "remove-copy", placementId: opId, sourceWitness },
  { kind: "unlink", placementId: opId },
  { kind: "relink", placementId: opId, checkout },
  { kind: "forget", placementId: opId },
  { kind: "setup", destination: registered, claudeAlias: true },
];

const isPlacementAction = Schema.is(Skills.SkillPlacementAction);
const isPlacementDestination = Schema.is(Skills.SkillPlacementDestination);
const isLibraryRef = Schema.is(Skills.SkillPlacementLibraryRef);
const decodeHistoryQuery = Schema.decodeUnknownOption(Skills.SkillListOperationsInput);

it("round-trips the eight Copy, Link and Setup actions and defaults edited overwrite to false", () => {
  const decode = Schema.decodeUnknownSync(Skills.SkillPreviewOperationInput);
  const encode = Schema.encodeSync(Skills.SkillPreviewOperationInput);
  for (const action of actions) {
    const decoded = decode({ action });
    assert.deepEqual(decode(encode(decoded)), decoded);
  }
  assert.deepInclude(decode({ action: actions[3] }).action, { overwriteEdited: false });
  assert.deepInclude(
    decode({ action: { kind: "update", mode: "copy", placementId: opId, source } }).action,
    { overwriteEdited: false },
  );
  for (const action of [
    { kind: "update", mode: "link", placementId: opId, source },
    { kind: "relink", placementId: opId },
    { kind: "setup", destination: environment, claudeAlias: false },
  ]) {
    assert.isTrue(isPlacementAction(decode({ action }).action));
  }
});

it("rejects foreign action tags, client locators, and out-of-scope targets and options", () => {
  const valid = Schema.decodeUnknownOption(Skills.SkillPreviewOperationInput);
  for (const action of [
    { kind: "park" },
    { kind: "apply-migration" },
    { kind: "unknown" },
    { ...actions[0], path: "/workspace/override" },
    { ...actions[0], source: { ...source, path: "/workspace/source" } },
    { ...actions[0], destination: { ...checkout, path: "/workspace/override" } },
    { ...actions[0], destination: { kind: "checkout", threadId: "thread" } },
    { ...actions[1], destination: checkout },
    { ...actions[2], mode: "link" },
    { ...actions[3], sourceWitness: { ...sourceWitness, path: "/witness" } },
    { ...actions[5], checkout: registered },
    { kind: "setup", destination: checkout, claudeAlias: false },
    { kind: "setup", destination: registered },
    { kind: "setup", destination: environment, claudeAlias: true },
  ]) {
    assert.equal(valid({ action })._tag, "None", JSON.stringify(action));
  }
  assert.equal(valid({ action: actions[0], absolutePath: "/workspace/override" })._tag, "None");
});

it("decodes the individual placement refs and bounds the leaf and inventory witness IDs", () => {
  const validLeaf = Schema.is(Skills.SkillPlacementLeaf);
  assert.isTrue(validLeaf("é".repeat(127) + "a"));
  for (const leaf of ["é".repeat(128), ".Git", ".t3-skill-Stage-a", "one/two", "..", "aux"]) {
    assert.isFalse(validLeaf(leaf));
  }
  assert.isTrue(isPlacementDestination(checkout));
  assert.isTrue(isLibraryRef(source));
  assert.isFalse(isLibraryRef({ ...source, packageId: "a".repeat(129) }));
  const validWitness = Schema.is(Skills.SkillPlacementSourceWitness);
  assert.isTrue(validWitness(sourceWitness));
  assert.isFalse(validWitness({ ...sourceWitness, aliasId: opId + "a" }));
});

it("accepts only the review keys on Apply and the three explicit repair dispositions on Undo Preview", () => {
  const apply = { reviewId: opId, requestId: "request", operationClass: "filesystem" };
  for (const schema of [Skills.SkillApplyOperationInput, Skills.SkillApplyUndoInput]) {
    const valid = Schema.is(schema);
    assert.isTrue(valid(apply));
    assert.isTrue(valid({ ...apply, operationClass: "library" }));
    assert.isFalse(valid({ ...apply, path: "/client" }));
    assert.isFalse(valid({ ...apply, reviewId: opId + "0" }));
    assert.isFalse(valid({ ...apply, requestId: "x".repeat(129) }));
  }
  const undo = { opId, operationClass: "filesystem" };
  const validUndo = Schema.is(Skills.SkillPreviewUndoInput);
  assert.isTrue(validUndo({ ...undo, purpose: "undo" }));
  for (const disposition of ["restore", "restore-saved", "acknowledge"]) {
    assert.isTrue(validUndo({ ...undo, purpose: "repair", disposition }));
  }
  assert.isFalse(validUndo({ ...undo, purpose: "repair", disposition: "checkout-unregistered" }));
  assert.isFalse(validUndo({ ...undo, purpose: "undo", disposition: "restore" }));
});

const file = { relativePath: "SKILL.md", bytes: 42, executable: false };
const target = {
  targetIdentity,
  label: "Project",
  path: "/workspace/my-skill",
  before: { entryKind: "absent", treeFingerprint: null },
  after: {
    entryKind: "directory",
    treeFingerprint: source.revisionId,
    revisionId: source.revisionId,
    files: [file],
  },
  gitEffect: "stageable-copy",
  inverse: { available: true },
};
const ready = {
  kind: "ready",
  reviewId: opId,
  expiresAt: 300_000,
  action: { kind: "install-copy" },
  direction: "forward",
  operationClass: "filesystem",
  targets: [target],
  undo: { available: false, reason: "undo-unavailable" },
  readiness: [],
};

const decodePreview = Schema.decodeUnknownOption(Skills.SkillOperationPreviewResult);
const encodePreview = Schema.encodeUnknownOption(Skills.SkillOperationPreviewResult);
const decodeWireError = Schema.decodeUnknownSync(Skills.SkillOperationError);
const encodeWireError = Schema.encodeSync(Skills.SkillOperationError);

it("round-trips the reserved operation id on a post-admission error", () => {
  const wire = { _tag: "SkillOperationError", reason: "storage-error", opId } as const;
  assert.deepEqual(encodeWireError(decodeWireError(wire)), wire);
});

it("carries distinct descriptor fingerprints for the reviewed and prepared Copy trees", () => {
  const valid = Schema.is(Skills.SkillOperationTargetPreview);
  const before = { ...target.after, treeFingerprint: "sha256:" + "a".repeat(64) };
  const after = { ...target.after, treeFingerprint: "sha256:" + "b".repeat(64) };
  assert.isTrue(valid({ ...target, before, after }));
  assert.isTrue(valid({ ...target, before: { ...target.before, treeFingerprint: null }, after }));
  assert.isFalse(
    valid({ ...target, before, after: { ...after, treeFingerprint: after.treeFingerprint + "0" } }),
  );
});

const portablePathWithBytes = (size: number) =>
  ("é".repeat(127) + "/").repeat(Math.floor((size - 1) / 255)) + "a".repeat(((size - 1) % 255) + 1);

it("bounds preview paths by UTF-8 bytes and files per image and requires opaque target identities", () => {
  const valid = Schema.is(Skills.SkillOperationTargetPreview);
  const files = Array.from({ length: 512 }, () => file);
  const path = "/" + "é".repeat(2047) + "a";
  const relativePath = portablePathWithBytes(4096);
  assert.isTrue(valid({ ...target, path, after: { ...target.after, files } }));
  assert.isFalse(valid({ ...target, path: path + "a" }));
  assert.isFalse(valid({ ...target, after: { ...target.after, files: [...files, file] } }));
  assert.isTrue(
    valid({ ...target, after: { ...target.after, files: [{ ...file, relativePath }] } }),
  );
  for (const invalidFile of [
    { ...file, relativePath: relativePath + "a" },
    { ...file, relativePath: "/workspace/file" },
    { ...file, relativePath: "../file" },
    { ...file, relativePath: "C:\\project\\file" },
    { ...file, relativePath: "..\\file" },
    { ...file, relativePath: "C:/file" },
    { ...file, bytes: -1 },
    { ...file, bytes: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    assert.isFalse(valid({ ...target, after: { ...target.after, files: [invalidFile] } }));
  }
  assert.isTrue(valid({ ...target, after: { ...target.after, files: [{ ...file, bytes: 0 }] } }));
  assert.isFalse(valid({ ...target, targetIdentity: { dev: "1", ino: "2", birthTime: {} } }));
  assert.isFalse(valid({ ...target, targetIdentity: "/private/recorded/locator" }));
});

it("bounds ready targets, readiness entries and the full UTF-8 preview envelope", () => {
  const valid = Schema.is(Skills.SkillOperationPreviewResult);
  const targets = Array.from({ length: 64 }, () => target);
  const readiness = Array.from({ length: 64 }, () => ({
    instanceId: "driver-1",
    driver: "cursor",
    mode: "auto",
    status: "external-link-unqualified",
    offerCopy: true,
  }));
  assert.isTrue(valid({ ...ready, targets, readiness }));
  assert.isFalse(valid({ ...ready, targets: [...targets, target] }));
  assert.isFalse(valid({ ...ready, readiness: [...readiness, readiness[0]] }));
  assert.isFalse(valid({ ...ready, expiresAt: 0 }));

  const withFilePaths = (fill: string) => ({
    ...ready,
    targets: [
      {
        ...target,
        after: {
          ...target.after,
          files: Array.from({ length: 64 }, (_, i) => ({
            ...file,
            relativePath: i === 0 ? fill : portablePathWithBytes(4040),
          })),
        },
      },
    ],
  });
  const encoder = new TextEncoder();
  const remaining = 256 * 1024 - encoder.encode(JSON.stringify(withFilePaths("a"))).length + 1;
  assert.isAbove(remaining, 0);
  assert.isAtMost(remaining, 4095);
  assert.isTrue(valid(withFilePaths(portablePathWithBytes(remaining))));
  assert.isFalse(valid(withFilePaths(portablePathWithBytes(remaining + 1))));
  const withReadiness = { ...withFilePaths("a"), readiness: [readiness[0]!] };
  const rawRemaining = 256 * 1024 - encoder.encode(JSON.stringify(withReadiness)).length + 1;
  const exact = {
    ...withFilePaths(portablePathWithBytes(rawRemaining)),
    readiness: withReadiness.readiness,
  };
  assert.equal(decodePreview(exact)._tag, "Some");
  assert.equal(encodePreview(exact)._tag, "Some");
  assert.equal(encodePreview(withFilePaths(portablePathWithBytes(remaining + 1)))._tag, "None");
  assert.equal(
    decodePreview({
      ...exact,
      readiness: [{ ...readiness[0]!, instanceId: readiness[0]!.instanceId + " " }],
    })._tag,
    "None",
  );
});

it("keeps repair acknowledgement disclosures and alternate dispositions in the review envelope", () => {
  const valid = Schema.is(Skills.SkillOperationPreviewResult);
  const review = {
    ...ready,
    direction: "repair",
    action: { kind: "update", mode: "copy" },
    offeredDispositions: ["acknowledge"],
    disclosures: {
      checkoutGone: false,
      checkoutUnregistered: true,
      releasesOwnership: true,
      dropsSavedUndo: true,
      unpinsSourceUndo: false,
      preservesNewerOwnedEdits: false,
      unadoptedLeafPreserved: false,
      reconciledLeafState: "checkout-unregistered",
      reviewSummary: "Storage cleanup may delete a slot moved back into the worktree later.",
    },
  };
  assert.isTrue(valid(review));
  const refused = {
    kind: "refused",
    action: review.action,
    direction: review.direction,
    reason: "checkout-unregistered",
    offeredDispositions: ["acknowledge"],
    targets: [],
  };
  assert.isTrue(valid(refused));
  const manualClear = {
    ...refused,
    reason: "repair-manual-clear",
    correctiveAction: "Move the remaining slots aside manually and preview again.",
    targets: [
      {
        ...target,
        path: "/checkout/.t3-skill-quarantine-example",
        gitEffect: "none",
        inverse: { available: false, reason: "undo-unavailable" },
        before: { entryKind: "other", treeFingerprint: null },
        after: { entryKind: "other", treeFingerprint: null },
      },
    ],
  };
  assert.equal(encodePreview(manualClear)._tag, "Some");
  assert.deepEqual(decodePreview(manualClear), encodePreview(manualClear));
  assert.isTrue(valid({ ...refused, kind: "unchanged", reason: "already-current" }));
  assert.isFalse(valid({ ...refused, reviewId: opId }));

  const setupRepair = {
    ...ready,
    action: { kind: "setup" },
    direction: "repair",
    targets: [],
    offeredDispositions: ["acknowledge"],
  };
  const setupAcknowledgement = "release-claim-keep-directories-and-claude-alias";
  const setupReview = { ...setupRepair, setupAcknowledgement };
  const decode = Schema.decodeUnknownSync(Skills.SkillOperationPreviewResult);
  const encode = Schema.encodeSync(Skills.SkillOperationPreviewResult);
  const decoded = decode(setupReview, { onExcessProperty: "error" });
  assert.propertyVal(decoded, "setupAcknowledgement", setupAcknowledgement);
  assert.deepEqual(decode(encode(decoded)), decoded);
  assert.notProperty(decode(setupRepair), "setupAcknowledgement");
  assert.isFalse(valid({ ...setupRepair, setupAcknowledgement: "release-claim" }));
  assert.isFalse(valid({ ...refused, setupAcknowledgement }));
});

it("bounds Apply outcomes and history pages and keeps journal-only fields off the wire", () => {
  const outcome = { targetIdentity, status: "not-attempted", reason: "changed-copy" };
  const targets = Array.from({ length: 64 }, () => outcome);
  const apply = { opId, receipt: "existing", status: "pending", targets };
  const validApply = Schema.is(Skills.SkillOperationApplyResult);
  assert.isTrue(validApply(apply));
  assert.isTrue(validApply({ ...apply, status: "retired" }));
  assert.isTrue(validApply({ ...apply, receipt: "reserved", status: "applied" }));
  assert.isTrue(validApply({ ...apply, receipt: "reserved", status: "retired" }));
  assert.isFalse(validApply({ ...apply, receipt: "reserved" }));
  assert.isFalse(validApply({ ...apply, targets: [...targets, outcome] }));

  const decode = Schema.decodeUnknownSync(Skills.SkillListOperationsInput);
  assert.deepEqual(decode({}), { limit: 50 });
  for (const limit of [1, 100])
    assert.deepEqual(decode({ limit, cursor: "c" }), { limit, cursor: "c" });
  assert.deepEqual(decode({ opId }), { opId: SkillOperationId.make(opId) });
  const invalidQueries: ReadonlyArray<unknown> = [
    { limit: 0 },
    { limit: 101 },
    { cursor: "x".repeat(513) },
    { opId, limit: 1 },
    { opId, cursor: "c" },
  ];
  for (const invalid of invalidQueries) {
    assert.equal(decodeHistoryQuery(invalid)._tag, "None");
  }

  const operation = {
    opId,
    action: { kind: "remove-copy" },
    direction: "forward",
    operationClass: "filesystem",
    status: "pending",
    createdAt: 1,
    finishedAt: null,
    targetIdentity,
    targets: [outcome],
  };
  const validHistory = Schema.is(Skills.SkillListOperationsResult);
  const operations = Array.from({ length: 100 }, () => operation);
  assert.isTrue(validHistory({ operations, nextCursor: null }));
  assert.isFalse(validHistory({ operations: [...operations, operation], nextCursor: null }));
  assert.isFalse(
    validHistory({ operations: [{ ...operation, issuerSessionId: "internal" }], nextCursor: null }),
  );
  assert.isFalse(
    validHistory({
      operations: operations.map(() => ({ ...operation, targets })),
      nextCursor: null,
    }),
  );
});

it("encodes only a bounded safe operation error", () => {
  const decode = Schema.decodeUnknownOption(Skills.SkillOperationError, {
    onExcessProperty: "error",
  });
  const error = {
    _tag: "SkillOperationError",
    reason: "repair-manual-clear",
    targetIdentity,
    correctiveAction: "Move the slot aside and preview again.",
  };
  assert.equal(decode(error)._tag, "Some");
  assert.equal(decode({ ...error, reason: "arbitrary-cause" })._tag, "None");
  assert.equal(decode({ ...error, correctiveAction: "é".repeat(2048) + "a" })._tag, "None");
  assert.equal(decode({ ...error, cause: "private details" })._tag, "None");
});

it("decodes the refusal vocabulary used by the merged Skills services", () => {
  const valid = Schema.is(Skills.SkillOperationReason);
  const mergedReasons = [
    "invalid-plan",
    "target-conflict",
    "undo-capacity",
    "undo-unavailable",
    "invalid-transition",
    "request-conflict",
    "storage-error",
    "team-host",
    "route-forbidden",
    "scope-required",
    "target-unavailable",
    "scratch",
    "wrong-checkout",
    "checkout-fallback",
    "read-only-task",
    "unowned-repository",
    "registered-git-file",
    "subdirectory-worktree",
    "link-requires-owned-git",
    "alternate-parent",
    "parent-missing",
    "invalid-leaf",
    "symlink",
    "wrong-type",
    "protected",
    "changed",
    "unreadable",
    "snapshot-expired",
    "snapshot-mismatch",
    "lexical-evidence",
    "missing-evidence",
    "truncated-evidence",
    "unknown-tag",
    "ambiguous-copy",
    "revision-not-found",
    "revision-corrupt",
    "revision-unavailable",
    "component-not-found",
    "not-skill",
    "invalid-input",
    "invalid-frontmatter",
    "unsupported-layout",
    "unsafe-path",
    "limit",
    "library-storage-error",
    "cache-conflict",
    "io",
    "worker-unavailable",
    "worker-lost",
    "result-undeliverable",
    "target-occupied",
    "physical-conflict",
    "session-capacity",
    "total-capacity",
    "invalid-evidence",
    "expired",
    "generation-ended",
    "preimage-too-large",
    "not-reproducible",
    "already-undone",
    "ownership-removed",
    "parent-changed",
    "alias-tracked-in-git",
    "directory-not-empty",
    "worktree-setup-unsupported",
    "claude-alias-unsupported",
    "claude-alias-requires-owned-git",
    "core-symlinks-disabled",
    "claude-directory-conflict",
    "claude-entry-conflict",
    "claude-foreign-alias",
    "claude-staged-conflict",
    "review-invalid",
    "review-expired",
    "review-used",
    "stale-grant",
    "placement-unavailable",
    "unsupported-platform",
    "git-exclude-unavailable",
    "git-exclude-ineffective",
    "changed-copy",
    "repair-required",
    "repair-manual-clear",
    "checkout-gone",
    "checkout-unregistered",
    "restored",
    "resolved",
    "busy",
  ];
  for (const reason of mergedReasons) assert.isTrue(valid(reason), reason);
  assert.isFalse(valid("raw-sql-error"));
});
