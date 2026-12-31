import type { EnvironmentId } from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";

import type { useGT } from "gt-react";

import { ensureLocalApi } from "../../localApi";
import { readEnvironment } from "../../state/environments";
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

/** Asks before a sign-in change stops the threads the server counted. */
export function askToStopThreads(
  gt: ReturnType<typeof useGT>,
  action: "changeAccount" | "signOut",
  {
    environmentId,
    provider,
    count,
  }: { readonly environmentId: EnvironmentId; readonly provider: string; readonly count: number },
): Promise<boolean> {
  const values = {
    provider,
    environment: readEnvironment(environmentId)?.label ?? environmentId,
    count,
  };
  return ensureLocalApi().dialogs.confirm(
    action === "changeAccount"
      ? gt(
          "Change the {provider} account on {environment}? This stops {count, plural, one {{count} running thread that uses} other {{count} running threads that use}} this sign-in, even if you don't finish. Thread history is kept.",
          values,
        )
      : gt(
          "Sign out of {provider} on {environment}? This stops {count, plural, one {{count} running thread that uses} other {{count} running threads that use}} this sign-in. Thread history is kept.",
          values,
        ),
  );
}

/** Asks before every sign-out, also when no thread is running. */
export function askToSignOut(
  gt: ReturnType<typeof useGT>,
  { environmentId, provider }: { readonly environmentId: EnvironmentId; readonly provider: string },
): Promise<boolean> {
  return ensureLocalApi().dialogs.confirm(
    gt(
      "Sign out of {provider} on {environment}? This stops running threads that share this sign-in. Thread history is kept.",
      { provider, environment: readEnvironment(environmentId)?.label ?? environmentId },
    ),
  );
}
