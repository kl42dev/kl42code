import { expect, it } from "@effect/vitest";
import { ompSessionLease, ompSessionHeaderId } from "./takeover.ts";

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
