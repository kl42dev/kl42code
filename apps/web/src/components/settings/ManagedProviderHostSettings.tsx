import {
  canStopManagedHost,
  managedHostPresentation,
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
  const [pending, setPending] = useState(false);
  const [acknowledged, setAcknowledged] = useState<string>();
  const [failure, setFailure] = useState<{ readonly epoch: string; readonly text: string }>();
  const error = failure?.epoch === host.epoch ? failure?.text : undefined;
  const stopping =
    pending ||
    (acknowledged !== undefined &&
      acknowledged === host.epoch &&
      (host.phase === "idle" || host.phase === "running"));
  const display = managedHostPresentation(
    stopping ? { ...host, phase: "stopping" } : host,
    enabled,
    m,
  );
  const run = async () => {
    const expectedEpoch = host.epoch;
    if (!expectedEpoch || stopping || !allowed || readOnly) return;
    setPending(true);
    setFailure(undefined);
    const result = await stop({ environmentId, input: { instanceId, expectedEpoch } });
    setPending(false);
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
      description={m(managedHostStopDescription)}
      control={
        canStopManagedHost(host) ? (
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
        ) : undefined
      }
    >
      <div className="mt-2 grid gap-1 text-xs text-muted-foreground">
        {display.reason ? <p>{display.reason}</p> : null}
        {display.counts ? <p>{display.counts}</p> : null}
        {display.versions ? <p>{display.versions}</p> : null}
        {error ? (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        ) : null}
        {host.epoch !== undefined ? (
          <p>{gt("Stop the host before removing this provider.")}</p>
        ) : null}
      </div>
    </SettingsRow>
  );
}
