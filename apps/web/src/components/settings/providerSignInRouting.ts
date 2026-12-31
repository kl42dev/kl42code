import type { EnvironmentId } from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";

import { readPreparedConnection } from "../../state/session";

/**
 * Where a provider's sign-in should send its callback: `server` when this client runs on the
 * server's own machine, so the vendor's page can reach the server's localhost, and `client`
 * otherwise. An SSH tunnel also gives a loopback URL, but only for the forwarded API port, so the
 * provider's callback port on the remote stays unreachable.
 */
export function readProviderAuthCallbackMode(environmentId: EnvironmentId): "server" | "client" {
  const connection = readPreparedConnection(environmentId);
  return connection !== null &&
    connection.target._tag !== "SshConnectionTarget" &&
    isLoopbackHost(new URL(connection.httpBaseUrl).hostname)
    ? "server"
    : "client";
}
