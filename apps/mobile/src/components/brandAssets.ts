import Constants from "expo-constants";

const appVariant = Constants.expoConfig?.extra?.appVariant;

export const isKl42 = appVariant === "kl42";
export const T3_CODE_BRAND_MARK_SOURCE = isKl42
  ? require("../../../../assets/kl42/light/code-icon-128.png")
  : appVariant === "development"
    ? require("../../../../assets/dev/blueprint-ios-1024.png")
    : appVariant === "preview"
      ? require("../../../../assets/nightly/nightly-ios-1024.png")
      : require("../../../../assets/prod/black-ios-1024.png");
