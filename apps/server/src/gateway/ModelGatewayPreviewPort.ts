import { PreviewTunnelPortRefusedError } from "@t3tools/contracts";
import { normalizeHostname } from "@t3tools/shared/hostClassification";
import * as NetAddress from "effect/net/NetAddress";

import type { ModelGateway } from "./ModelGateway.ts";

function loopbackPort(rawUrl: string): number | undefined {
  const url = URL.parse(rawUrl);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return undefined;
  const host = normalizeHostname(url.hostname);
  if (host !== "localhost" && !host.endsWith(".localhost")) {
    const parsed = NetAddress.ipFromString(host);
    if (parsed._tag === "Failure") return undefined;
    const address = NetAddress.toCanonical(parsed.success);
    if (!NetAddress.isLoopback(address) && !NetAddress.isUnspecified(address)) return undefined;
  }
  return url.port === "" ? (url.protocol === "http:" ? 80 : 443) : Number(url.port);
}

export function previewPortRefusal(
  gateway: ModelGateway["Service"],
  target: number | string,
): PreviewTunnelPortRefusedError | undefined {
  const port = gateway.boundPort();
  if (port === undefined) return undefined;
  if (port === (typeof target === "number" ? target : loopbackPort(target))) {
    return new PreviewTunnelPortRefusedError({ port });
  }
  return undefined;
}
