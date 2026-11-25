import {
  ExecutionEnvironmentCapabilities,
  RunAttemptId,
  RunId,
  ThreadId,
  type ManagedProviderHost,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import {
  canConfigurePiDurable,
  canRemoveManagedProvider,
  canStopManagedHost,
  isManagedHostStopPending,
  managedHostPresentation,
  managedHostRecoveryTarget,
  managedHostSettingsDescription,
  managedRecoveryPresentation,
  settleManagedHostStop,
  showsPiDurableInstance,
} from "./managedProviderHost.ts";

const decodeCapabilities = Schema.decodeUnknownSync(ExecutionEnvironmentCapabilities);

const provider = {
  instanceId: ProviderInstanceId.make("durable-fixture"),
  driver: ProviderDriverKind.make("piDurable"),
  enabled: false,
  installed: false,
  version: null,
  status: "disabled",
  auth: { status: "unknown" },
  checkedAt: "2026-11-23T00:00:00Z",
  models: [],
  slashCommands: [],
  skills: [],
} satisfies ServerProvider;

const epoch = "94184713-3664-4f01-8889-a4576eb7acd1";

it("hides Pi Durable on older servers and keeps an existing host manageable with development disabled", () => {
  const capabilities = decodeCapabilities({});
  expect(canConfigurePiDurable(capabilities, undefined)).toBe(false);
  expect(showsPiDurableInstance(false, provider)).toBe(false);
  const host = {
    phase: "running",
    activeCount: 1,
    parkedCount: 0,
    epoch,
  } as const;
  expect(showsPiDurableInstance(false, { ...provider, managedHost: host })).toBe(true);
  expect(canRemoveManagedProvider({ ...provider, managedHost: host })).toBe(false);
  expect(
    canRemoveManagedProvider({
      ...provider,
      managedHost: {
        phase: "stopped",
        activeCount: 0,
        parkedCount: 0,
      },
    }),
  ).toBe(true);
});

it("keeps an epoch-less unresolved host visible and blocks removal until reconciliation", () => {
  const unresolved = {
    ...provider,
    managedHost: {
      phase: "recovery-required",
      activeCount: 0,
      parkedCount: 0,
      countsKnown: false,
      recovery: { state: "blocked", blocker: "receipt-unverified" },
      queueHeld: true,
      removalBlocked: true,
    },
  } as const satisfies ServerProvider;
  expect(showsPiDurableInstance(false, unresolved)).toBe(true);
  expect(canStopManagedHost(unresolved.managedHost)).toBe(false);
  expect(canRemoveManagedProvider(unresolved)).toBe(false);
  expect(managedHostPresentation(unresolved.managedHost, false)).toMatchObject({
    status: "Recovery required",
    counts: "Work count unknown",
    queue: "Queue held after Stop",
  });
  expect(
    managedHostPresentation({ phase: "stopped", activeCount: 0, parkedCount: 0 }, false).counts,
  ).toBeNull();
  for (const phase of ["stopped", "unavailable"] as const) {
    for (const countsKnown of [false, true] as const) {
      expect(
        managedHostPresentation({ phase, activeCount: 0, parkedCount: 0, countsKnown }, false)
          .counts,
      ).toBeNull();
    }
  }
});

it("keeps Stop available with a verified epoch while refusing to display stale work counts", () => {
  const host = {
    phase: "recovery-required",
    activeCount: 4,
    parkedCount: 1,
    epoch,
    reason: "resume-required",
    recovery: { state: "reconnecting" },
    countsKnown: false,
  } as const satisfies ManagedProviderHost;
  expect(canStopManagedHost(host)).toBe(true);
  expect(managedHostPresentation(host, true)).toMatchObject({
    status: "Reconnecting to the agent",
    counts: "Work count unknown",
  });
  expect(
    managedHostPresentation(
      {
        ...host,
        phase: "running",
        recovery: { state: "draining" },
        countsKnown: true,
        backgroundCount: 3,
      },
      true,
    ),
  ).toMatchObject({
    status: "Finishing work on the previous version",
    counts: "1 active · 3 background · 1 parked",
  });
});

it("ignores a pending or acknowledged Stop for a replaced epoch", () => {
  const host = { phase: "running", activeCount: 1, parkedCount: 0, epoch } as const;
  const replaced = { ...host, epoch: "70fb24fe-1270-41ba-bdf7-4a5a4507df8b" };
  const originalStop = { epoch, status: "pending" } as const;
  const newStop = { epoch: replaced.epoch, status: "pending" } as const;
  const failure = { status: "failed", text: "Stop failed on the current host" } as const;
  const acknowledged = settleManagedHostStop(originalStop, originalStop, {
    status: "acknowledged",
  });
  expect(isManagedHostStopPending(host, originalStop)).toBe(true);
  expect(isManagedHostStopPending(host, acknowledged)).toBe(true);
  expect(isManagedHostStopPending(replaced, originalStop)).toBe(false);
  expect(isManagedHostStopPending(replaced, acknowledged)).toBe(false);
  expect(isManagedHostStopPending({ ...host, phase: "recovery-required" }, acknowledged)).toBe(
    false,
  );
  expect(settleManagedHostStop(newStop, originalStop, failure)).toBe(newStop);
  const newFailure = settleManagedHostStop(newStop, newStop, failure);
  expect(newFailure).toEqual({ ...failure, epoch: replaced.epoch });
  expect(isManagedHostStopPending(replaced, newFailure)).toBe(false);
  expect(settleManagedHostStop(newFailure, originalStop, { status: "acknowledged" })).toBe(
    newFailure,
  );
});

it("only offers recovery retry for the advertised attempt outside a Stop hold when permitted", () => {
  const target = {
    threadId: ThreadId.make("recovery-thread"),
    runId: RunId.make("recovery-run"),
    attemptId: RunAttemptId.make("recovery-attempt"),
  };
  const host = {
    phase: "recovery-required",
    activeCount: 0,
    parkedCount: 0,
    recovery: { state: "blocked", blocker: "credential-unavailable" },
    retryTarget: target,
  } as const satisfies ManagedProviderHost;
  expect(canStopManagedHost(host)).toBe(false);
  expect(managedHostRecoveryTarget(host)).toEqual(target);
  expect(managedHostRecoveryTarget(host, { retryAllowed: true, readOnly: false })).toEqual(target);
  expect(managedHostRecoveryTarget(host, { retryAllowed: false })).toBeUndefined();
  expect(managedHostRecoveryTarget(host, { retryAllowed: true, readOnly: true })).toBeUndefined();
  expect(managedHostRecoveryTarget({ ...host, recovery: { state: "recovering" } })).toBeUndefined();
  expect(managedHostRecoveryTarget({ ...host, queueHeld: true })).toBeUndefined();
});

it.each([
  ["no-model", "No model available."],
  ["permission-error", "Permission required or denied."],
  ["worktree-missing", "Worktree setup required."],
] as const)("presents failure-hold blocker %s", (blocker, expectedReason) => {
  expect(managedRecoveryPresentation({ state: "blocked", blocker })).toEqual({
    status: "Recovery required",
    reason: expectedReason,
  });
});

it("explains recovery dependency on unresolved holds and release actions only when reconciled", () => {
  expect(
    managedHostSettingsDescription({
      phase: "recovery-required",
      activeCount: 0,
      parkedCount: 0,
      queueHeld: true,
      countsKnown: false,
      recovery: { state: "recovering", blocker: "linux-teardown-unverified" },
    }),
  ).toBe("Queued messages stay held until recovery finishes.");
  expect(
    managedHostSettingsDescription({
      phase: "recovery-required",
      activeCount: 0,
      parkedCount: 0,
      queueHeld: true,
      countsKnown: false,
      recovery: { state: "blocked", blocker: "receipt-unverified" },
    }),
  ).toBe("Queued messages stay held until recovery is resolved.");
  expect(
    managedHostSettingsDescription({
      phase: "recovery-required",
      activeCount: 0,
      parkedCount: 0,
      queueHeld: true,
    }),
  ).toBe("Queued messages stay held until recovery is resolved.");
  const unresolvedWithEpoch = {
    phase: "recovery-required",
    activeCount: 0,
    parkedCount: 0,
    queueHeld: true,
    countsKnown: false,
    recovery: { state: "recovering", blocker: "linux-teardown-unverified" },
    epoch,
  } as const satisfies ManagedProviderHost;
  expect(canStopManagedHost(unresolvedWithEpoch)).toBe(true);
  expect(managedHostSettingsDescription(unresolvedWithEpoch)).toBe(
    "Queued messages stay held until recovery finishes.",
  );
  expect(
    managedHostSettingsDescription({
      ...unresolvedWithEpoch,
      recovery: { state: "blocked", blocker: "receipt-unverified" },
    }),
  ).toBe("Queued messages stay held until recovery is resolved.");
  expect(
    managedHostSettingsDescription({
      phase: "stopped",
      activeCount: 0,
      parkedCount: 0,
      queueHeld: true,
    }),
  ).toBe("Use Resume, Send now, or send a new message to release the queue.");
  expect(
    managedHostSettingsDescription({
      phase: "running",
      activeCount: 1,
      parkedCount: 0,
      epoch,
    }),
  ).toBe("Stopping interrupts work on this instance and holds its queue until you resume it.");
  expect(
    managedHostSettingsDescription({
      phase: "stopped",
      activeCount: 0,
      parkedCount: 0,
    }),
  ).toBeNull();
});

it("includes stop-before-remove guidance whenever an active host epoch is present", () => {
  expect(
    managedHostPresentation({ phase: "running", activeCount: 1, parkedCount: 0, epoch }, true)
      .removal,
  ).toBe("Stop the host before removing this provider.");
  expect(
    managedHostPresentation(
      { phase: "stopped", activeCount: 0, parkedCount: 0, removalBlocked: true },
      false,
    ).removal,
  ).toBe("Resolve recovery or cancel queued work before removing this provider.");
  expect(
    managedHostPresentation({ phase: "stopped", activeCount: 0, parkedCount: 0 }, false).removal,
  ).toBeNull();
});
