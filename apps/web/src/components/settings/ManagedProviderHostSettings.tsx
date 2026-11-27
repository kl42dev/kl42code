import {
  canStopManagedHost,
  isManagedHostStopPending,
  managedHostPresentation,
  managedHostRecoveryTarget,
  managedHostSettingsDescription,
  managedHostStopError,
  settleManagedHostStop,
  type ManagedHostStopState,
} from "@t3tools/client-runtime/managed-provider-host";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ManagedProviderHost, ProviderInstanceId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";
import { RetryProviderHostRecoveryButton } from "./RetryProviderHostRecoveryButton";

export function ManagedProviderHostSettings({
  environmentId,
  environmentLabel,
  instanceId,
  host,
  enabled,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly host: ManagedProviderHost;
  readonly enabled: boolean;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const allowed = useAtomValue(serverEnvironment.stopProviderHost.permissionAtom(environmentId));
  const retryAllowed = useAtomValue(
    serverEnvironment.retryProviderHostRecovery.permissionAtom(environmentId),
  );
  const stop = useAtomCommand(serverEnvironment.stopProviderHost, { reportFailure: false });
  const [stopState, setStopState] = useState<ManagedHostStopState>();
  const error =
    stopState?.status === "failed" && stopState.epoch === host.epoch ? stopState.text : undefined;
  const stopping = isManagedHostStopPending(host, stopState);
  const display = managedHostPresentation(
    stopping ? { ...host, phase: "stopping", countsKnown: false } : host,
    enabled,
    m,
  );
  const retryTarget = managedHostRecoveryTarget(host, { retryAllowed, readOnly });
  const showStop = canStopManagedHost(host);
  const hasDetails = Boolean(
    display.reason ||
    display.counts ||
    display.queue ||
    display.versions ||
    error ||
    display.removal,
  );
  const run = async () => {
    const expectedEpoch = host.epoch;
    if (!expectedEpoch || stopping || !allowed || readOnly) return;
    const request = { epoch: expectedEpoch, status: "pending" } as const;
    setStopState(request);
    const result = await stop({ environmentId, input: { instanceId, expectedEpoch } });
    const feedback =
      result._tag === "Success" && result.value.host.phase !== "recovery-required"
        ? ({ status: "acknowledged" } as const)
        : result._tag === "Failure" && !isAtomCommandInterrupted(result)
          ? ({
              status: "failed",
              text: managedHostStopError(squashAtomCommandFailure(result), m),
            } as const)
          : undefined;
    setStopState((current) => settleManagedHostStop(current, request, feedback));
  };
  return (
    <SettingsRow
      title={gt("Host on {environment}", { environment: environmentLabel })}
      status={<span role="status">{display.status}</span>}
      description={managedHostSettingsDescription(host, stopping, m) ?? undefined}
      control={
        retryTarget !== undefined || showStop ? (
          <div className="flex flex-wrap justify-end gap-2">
            {retryTarget === undefined ? null : (
              <RetryProviderHostRecoveryButton
                key={retryTarget.attemptId}
                environmentId={environmentId}
                target={{ ...retryTarget, instanceId }}
                disabled={stopping}
                readOnly={readOnly}
              />
            )}
            {showStop ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!allowed || stopping || readOnly}
                onClick={() => void run()}
              >
                {stopping
                  ? gt("Stopping")
                  : error || host.reason === "stop-stalled"
                    ? gt("Retry stop")
                    : gt("Stop host")}
              </Button>
            ) : null}
          </div>
        ) : undefined
      }
    >
      {hasDetails ? (
        <div className="mt-2 grid gap-1 text-xs text-muted-foreground">
          {display.reason ? <p>{display.reason}</p> : null}
          {display.counts ? <p>{display.counts}</p> : null}
          {display.queue ? <p>{display.queue}</p> : null}
          {display.versions ? <p>{display.versions}</p> : null}
          {error ? (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          ) : null}
          {display.removal ? <p>{display.removal}</p> : null}
        </div>
      ) : null}
    </SettingsRow>
  );
}
