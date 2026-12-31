import { PRODUCT_NAME, CLI_NAME, LEGACY_CLI_NAME } from "@t3tools/shared/brand";
import type { DesktopAppBranding } from "@t3tools/contracts";
import { isPrivateReleaseVersion, WS_APP_NAME } from "@t3tools/shared/cliRelease";
import {
  formatAppDisplayName,
  resolveHostedAppChannelLabel,
  resolveWebAppStageLabel,
} from "./branding.logic";

function readInjectedDesktopAppBranding(): DesktopAppBranding | null {
  if (typeof window === "undefined") {
    return null;
  }

  return window.desktopBridge?.getAppBranding() ?? null;
}

const injectedDesktopAppBranding = readInjectedDesktopAppBranding();
const hostedAppChannel = import.meta.env.VITE_HOSTED_APP_CHANNEL?.trim().toLowerCase();

export const DESKTOP_COMPUTER_NAME = injectedDesktopAppBranding?.computerName;
export const HOSTED_APP_CHANNEL =
  hostedAppChannel === "latest" || hostedAppChannel === "nightly" ? hostedAppChannel : null;
export const HOSTED_APP_CHANNEL_LABEL = resolveHostedAppChannelLabel(HOSTED_APP_CHANNEL);
export const APP_VERSION = import.meta.env.APP_VERSION || "0.0.0";

export const IS_KL42 = injectedDesktopAppBranding
  ? injectedDesktopAppBranding.baseName === PRODUCT_NAME
  : import.meta.env.VITE_KL42_BUILD === "1";
export const CLI_COMMAND = IS_KL42 ? CLI_NAME : LEGACY_CLI_NAME;
export const CLI_PRODUCT = IS_KL42 ? PRODUCT_NAME : "T3 Code";
const isWsBuild = isPrivateReleaseVersion(APP_VERSION);
export const APP_BASE_NAME =
  injectedDesktopAppBranding?.baseName ??
  (IS_KL42 ? PRODUCT_NAME : isWsBuild ? WS_APP_NAME : "T3 Code");
export const APP_STAGE_LABEL =
  injectedDesktopAppBranding?.stageLabel ??
  resolveWebAppStageLabel({
    hostedAppChannel: HOSTED_APP_CHANNEL,
    development: import.meta.env.DEV,
  });
export const APP_DISPLAY_NAME =
  injectedDesktopAppBranding?.displayName ??
  (IS_KL42
    ? APP_BASE_NAME
    : isWsBuild
      ? WS_APP_NAME
      : formatAppDisplayName({ baseName: APP_BASE_NAME, stageLabel: APP_STAGE_LABEL }));
export const DESKTOP_DOWNLOAD_URL = "https://t3.codes/download";
// Redirects to the App Store or Google Play to match the phone that opens it.
export const MOBILE_APP_URL = "https://t3.codes/mobile";
