export { DESKTOP_PROFILE_DIRNAME, PRODUCT_NAME as kl42Name } from "@t3tools/shared/brand";
declare const __KL42_BUILD__: boolean;
export const isKl42Build = typeof __KL42_BUILD__ !== "undefined" && __KL42_BUILD__;
export const encryptedStateName = (name: string, branded: boolean) =>
  branded ? "kl42-" + name : name;
