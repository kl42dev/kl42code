import { expect, it } from "vite-plus/test";
import { cleanDisplayText } from "./skillsOperationText.ts";

it("strips control characters, collapses whitespace, and bounds display names", () => {
  expect(cleanDisplayText("  A\u0000\u0081\u202e\u2066\u2028\u2029   B C  ", 3)).toBe("A B");
  expect(cleanDisplayText("😀abc", 1)).toBe("😀");
});
