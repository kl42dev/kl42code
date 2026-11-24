import { expect, it } from "@effect/vitest";
import { ompSessionHeaderId, ompSessionLease, ompSessionRestorableModels } from "./takeover.ts";

it("fails closed on held or unobservable native leases", () => {
  expect(ompSessionLease({ held: ["session"], unknown: [] }, "session")).toBe("held");
  expect(ompSessionLease({ held: [], unknown: ["session"] }, "session")).toBe("unknown");
  expect(ompSessionLease({}, "session")).toBe("unknown");
  expect(ompSessionLease({ held: [], unknown: [] }, "session")).toBe("free");
});

it("reads the identity behind OMP's reserved title slot", () => {
  expect(
    ompSessionHeaderId('{"type":"title","title":"Name"}\n{"type":"session","id":"original"}\n'),
  ).toBe("original");
  expect(ompSessionHeaderId('{"type":"session","id":"original"}\n')).toBe("original");
  expect(ompSessionHeaderId('{"type":"message","id":"wrong"}\n')).toBeUndefined();
});

it("resolves restorable OMP session models on the active branch and flags ambiguous truncated forks", () => {
  const branched = [
    JSON.stringify({ type: "session", id: "s1" }),
    JSON.stringify({ type: "model_change", id: "e1", parentId: null, model: "fixture/default" }),
    JSON.stringify({ type: "model_change", id: "e2", parentId: "e1", model: "fixture/abandoned" }),
    JSON.stringify({
      type: "model_change",
      id: "e3",
      parentId: "e1",
      role: "temporary",
      model: "fixture/restored",
    }),
    JSON.stringify({ type: "model_usage", id: "u1", parentId: "e2", activeLeafId: "e3" }),
  ].join("\n");
  expect(ompSessionRestorableModels(branched)).toEqual(["fixture/restored", "fixture/default"]);
  expect(ompSessionRestorableModels(branched, { requireUniformBranch: true })).toBe("ambiguous");

  const fallbackRole = [
    JSON.stringify({ type: "session", id: "s2" }),
    JSON.stringify({ type: "model_change", id: "e1", parentId: null, model: "fixture/base" }),
    JSON.stringify({
      type: "model_change",
      id: "e2",
      parentId: "e1",
      role: "fallback",
      model: "fixture/retry-hop",
    }),
  ].join("\n");
  expect(ompSessionRestorableModels(fallbackRole)).toEqual(["fixture/base"]);
  expect(ompSessionRestorableModels(fallbackRole, { requireUniformBranch: true })).toEqual([
    "fixture/base",
  ]);
});
