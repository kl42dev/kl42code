import { DEFAULT_BASE_FONT_SIZE, normalizeBaseFontSize } from "./appearancePreferences";

export const ANDROID_MIN_TOUCH_TARGET = 48;
const COMPOSER_ACTION_DEFAULT_SIZE = 44;
const COMPOSER_ACTION_LARGE_WIDTH = 62;

export function resolveComposerActionButtonSize(input: {
  readonly platform: string;
  readonly size?: "regular" | "large";
  readonly enforceAndroidTouchMinimum?: boolean;
}): { readonly width: number; readonly height: number } {
  const large = input.size === "large";
  if (input.platform === "android" && input.enforceAndroidTouchMinimum === true) {
    return {
      width: large ? COMPOSER_ACTION_LARGE_WIDTH : ANDROID_MIN_TOUCH_TARGET,
      height: ANDROID_MIN_TOUCH_TARGET,
    };
  }
  return {
    width: large ? COMPOSER_ACTION_LARGE_WIDTH : COMPOSER_ACTION_DEFAULT_SIZE,
    height: COMPOSER_ACTION_DEFAULT_SIZE,
  };
}

export function resolveAndroidControlSizing(baseFontSize: number) {
  const scale = normalizeBaseFontSize(baseFontSize) / DEFAULT_BASE_FONT_SIZE;
  const iconSize = Math.round(24 * scale);
  const buttonSize = Math.max(48, Math.round(48 * scale));
  const fabSize = Math.max(48, Math.round(56 * scale));

  return {
    scale,
    iconSize,
    smallIconSize: Math.round(16 * scale),
    mediumIconSize: Math.round(18 * scale),
    buttonSize,
    fabSize,
    largeFabSize: Math.round(96 * scale),
    menuWidth: Math.round(250 * scale),
    menuItemHeight: Math.max(48, Math.round(48 * scale)),
    fabClearance: fabSize * 2 + 36,
  };
}
