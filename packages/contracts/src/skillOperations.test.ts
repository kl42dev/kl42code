import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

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
