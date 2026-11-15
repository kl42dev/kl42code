import * as NodeNet from "node:net";

import { isSharedAddressSpaceHost, normalizeHostname } from "@t3tools/shared/hostClassification";

/**
 * Whether plain http to `hostname` is trusted as a WS overlay route: CGNAT
 * space (NetBird and similar, trusted by convention, not proven encrypted) or
 * a name under a configured `trustedOverlayDomainSuffixes` entry.
 */
export const isTrustedOverlayHost = (
  hostname: string,
  trustedOverlayDomainSuffixes: ReadonlyArray<string>,
) => {
  if (isSharedAddressSpaceHost(hostname)) return true;
  const host = normalizeHostname(hostname);
  if (NodeNet.isIP(host) !== 0) return false;
  return trustedOverlayDomainSuffixes.some((suffix) => {
    const domain = normalizeHostname(suffix.trim()).replace(/^\.+/u, "");
    return (
      domain.split(".").length >= 2 &&
      domain.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label)) &&
      (host === domain || host.endsWith(`.${domain}`))
    );
  });
};
