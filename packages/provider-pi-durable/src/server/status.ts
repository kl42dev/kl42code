import type { ManagedProviderHost, ManagedProviderHostReason } from "@t3tools/contracts";
import type { PiDurableHostStatus } from "@t3tools/contracts/piDurableHost";
import { PI_DURABLE_CODING_OFFER } from "../protocol/session.ts";
import { negotiateVersions } from "../protocol/management.ts";

export function emptyManagedHost(reason?: ManagedProviderHostReason): ManagedProviderHost {
  return {
    phase: reason === undefined || reason === "instance-disabled" ? "stopped" : "unavailable",
    activeCount: 0,
    parkedCount: 0,
    ...(reason === undefined ? {} : { reason }),
  };
}

export function managedHostFromStatus(status: PiDurableHostStatus): ManagedProviderHost {
  const version = status.offer.data[0];
  const incompatible =
    negotiateVersions(PI_DURABLE_CODING_OFFER, status.offer).data.state !== "compatible";
  const reason =
    status.phase === "stop-stalled"
      ? "stop-stalled"
      : incompatible && (status.phase === "running" || status.phase === "idle")
        ? "incompatible-host"
        : undefined;
  const countsKnown =
    reason === undefined && (status.phase === "idle" || status.phase === "running");
  return {
    phase:
      status.phase === "stop-stalled" || reason === "incompatible-host"
        ? "recovery-required"
        : status.phase,
    activeCount: status.work.active + status.work.background,
    parkedCount: status.work.parked,
    countsKnown,
    ...(countsKnown ? { backgroundCount: status.work.background } : {}),
    ...(version === undefined ? {} : { hostVersion: `${version.major}.${version.minor}` }),
    runtimeVersion: status.runtime.piDurableVersion,
    epoch: status.epoch,
    ...(reason === undefined ? {} : { reason }),
    ...(reason === "incompatible-host"
      ? { recovery: { state: "blocked", blocker: "incompatible-server" } }
      : {}),
  };
}
