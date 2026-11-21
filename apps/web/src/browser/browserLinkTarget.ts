import {
  AuthPreviewOperateScope,
  type BrowserLinkTarget,
  type PreviewRuntime,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { isLoopbackWebUrl } from "@t3tools/shared/preview";

import { ensureClientSettingsHydrated, getClientSettings } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { clientHostEnvironmentAtom } from "~/state/clientHostEnvironment";
import { readEnvironmentSupportsServerBrowser } from "~/state/entities";
import { readEnvironmentScope } from "~/state/session";
import { resolveDiscoveredServerUrl, resolvePreviewLinkOpen } from "./browserTargetResolver";
import { isPreviewAvailableFor, readDesktopLoadsLoopback } from "./previewRuntime";
import { isWebUrl } from "./webUrl";

export interface ResolveLinkTargetInput {
  readonly url: string;
  readonly event: {
    readonly metaKey: boolean;
    readonly ctrlKey: boolean;
    readonly button?: number | undefined;
  };
  readonly preference: BrowserLinkTarget;
  readonly canOpenInApp: boolean;
  readonly environmentIsRemote: boolean;
}

export function resolveLinkTarget(input: ResolveLinkTargetInput): BrowserLinkTarget {
  if (input.event.metaKey || input.event.ctrlKey || input.event.button === 1) return "system";
  if (!input.canOpenInApp) return "system";
  if (!isWebUrl(input.url)) return "system";
  if (input.preference === "app") return "app";
  // A remote environment's loopback address only loads in its own preview.
  return input.environmentIsRemote && isLoopbackWebUrl(input.url) ? "app" : "system";
}

/** Before hydration, the default "system" would ignore a saved "app" link target. */
export async function resolveBrowserLinkTargetPreference(): Promise<BrowserLinkTarget> {
  await ensureClientSettingsHydrated();
  return getClientSettings().browserLinkTarget;
}

export function canOpenLinksInApp(threadRef: ScopedThreadRef | null | undefined): boolean {
  return (
    threadRef != null &&
    readEnvironmentScope(threadRef.environmentId, AuthPreviewOperateScope) &&
    isPreviewAvailableFor(threadRef.environmentId)
  );
}

export function isRemoteEnvironmentThread(threadRef: ScopedThreadRef | null | undefined): boolean {
  return (
    threadRef != null && !appAtomRegistry.get(clientHostEnvironmentAtom(threadRef.environmentId))
  );
}

export function resolvePreviewLink(
  threadRef: ScopedThreadRef,
  runtime: PreviewRuntime | undefined,
  url: string,
) {
  return resolvePreviewLinkOpen({
    url,
    runtime,
    environmentIsRemote: isRemoteEnvironmentThread(threadRef),
    serverBrowser: readEnvironmentSupportsServerBrowser(threadRef.environmentId),
    desktopTunnel: readDesktopLoadsLoopback(threadRef.environmentId),
    rewriteLoopbackUrl: (loopbackUrl) =>
      resolveDiscoveredServerUrl(threadRef.environmentId, loopbackUrl),
  });
}
