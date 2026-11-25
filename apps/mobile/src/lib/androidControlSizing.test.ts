import { describe, expect, it } from "vite-plus/test";

import { ANDROID_MIN_TOUCH_TARGET, resolveComposerActionButtonSize } from "./androidControlSizing";

describe("resolveComposerActionButtonSize", () => {
  it.each([
    {
      name: "regular Android recovery action meets 48x48 dp minimum",
      input: { platform: "android", size: "regular" as const, enforceAndroidTouchMinimum: true },
      expected: { width: ANDROID_MIN_TOUCH_TARGET, height: ANDROID_MIN_TOUCH_TARGET },
    },
    {
      name: "large-controls Android recovery action keeps 62dp width and raises height to 48dp",
      input: { platform: "android", size: "large" as const, enforceAndroidTouchMinimum: true },
      expected: { width: 62, height: ANDROID_MIN_TOUCH_TARGET },
    },
    {
      name: "ordinary gate-closed Android regular action stays 44x44",
      input: { platform: "android", size: "regular" as const, enforceAndroidTouchMinimum: false },
      expected: { width: 44, height: 44 },
    },
    {
      name: "ordinary gate-closed Android large action stays 62x44",
      input: { platform: "android", size: "large" as const, enforceAndroidTouchMinimum: false },
      expected: { width: 62, height: 44 },
    },
    {
      name: "iOS regular recovery action stays 44x44",
      input: { platform: "ios", size: "regular" as const, enforceAndroidTouchMinimum: true },
      expected: { width: 44, height: 44 },
    },
    {
      name: "iOS large recovery action stays 62x44",
      input: { platform: "ios", size: "large" as const, enforceAndroidTouchMinimum: true },
      expected: { width: 62, height: 44 },
    },
  ])("$name", ({ input, expected }) => {
    expect(resolveComposerActionButtonSize(input)).toEqual(expected);
  });
});
