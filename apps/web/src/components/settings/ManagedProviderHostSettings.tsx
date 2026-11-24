import {
  canStopManagedHost,
  managedHostPresentation,
  managedHostRecoveryTarget,
  managedHostStopDescription,
  managedHostStopError,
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
  const stop = useAtomCommand(serverEnvironment.stopProviderHost, { reportFailure: false });
  const [pendingEpoch, setPendingEpoch] = useState<string>();
  const [acknowledged, setAcknowledged] = useState<string>();
  const [failure, setFailure] = useState<{ readonly epoch: string; readonly text: string }>();
  const error = failure?.epoch === host.epoch ? failure?.text : undefined;
  const stopping =
    (pendingEpoch !== undefined && pendingEpoch === host.epoch) ||
    (acknowledged !== undefined &&
      acknowledged === host.epoch &&
      (host.phase === "idle" || host.phase === "running"));
  const display = managedHostPresentation(
    stopping ? { ...host, phase: "stopping", countsKnown: false } : host,
    enabled,
    m,
  );
  const retryTarget = managedHostRecoveryTarget(host);
  const run = async () => {
    const expectedEpoch = host.epoch;
    if (!expectedEpoch || stopping || !allowed || readOnly) return;
    setPendingEpoch(expectedEpoch);
    setFailure(undefined);
    const result = await stop({ environmentId, input: { instanceId, expectedEpoch } });
    setPendingEpoch((current) => (current === expectedEpoch ? undefined : current));
    if (result._tag === "Success" && result.value.host.phase !== "recovery-required") {
      setAcknowledged(expectedEpoch);
    } else if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setFailure({
        epoch: expectedEpoch,
        text: managedHostStopError(squashAtomCommandFailure(result), m),
      });
    }
  };
  return (
    <SettingsRow
      title={gt("Host on {environment}", { environment: environmentLabel })}
      status={<span role="status">{display.status}</span>}
      description={host.epoch !== undefined ? m(managedHostStopDescription) : undefined}
      control={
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
          {canStopManagedHost(host) ? (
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
      }
    >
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
        {display.removal ? (
          <p>{display.removal}</p>
        ) : host.epoch !== undefined ? (
          <p>{gt("Stop the host before removing this provider.")}</p>
        ) : null}
      </div>
    </SettingsRow>
  );
}
