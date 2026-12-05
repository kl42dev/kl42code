type RuntimeProof = "ready" | "missing" | "blocked";

type ServiceUpdateLayout = "legacy" | "unproved";

interface UpdateRequestFacts {
  readonly phase: "request";
  readonly stopped: boolean;
  readonly pending: boolean;
  readonly layout: ServiceUpdateLayout;
}

interface FinishedFenceFacts {
  readonly phase: "finished-fence";
  readonly stopped: boolean;
  readonly owned: boolean;
  readonly layout: ServiceUpdateLayout;
  readonly source: "startup" | "operator";
  readonly matchesTerminalUpdate: boolean;
}

export interface PendingUpdateFacts {
  readonly phase:
    | "accept"
    | "online"
    | "trial"
    | "rollback"
    | "commit"
    | "operator-abandon"
    | "post-capture"
    | "post-restore";
  readonly stopped: boolean;
  readonly selectionMatches: boolean;
  readonly admission: { readonly ok: true } | { readonly ok: false; readonly reason: string };
  readonly database: "regular" | "missing" | "unsafe";
  readonly snapshot: "absent" | "matches" | "different-image" | "unproved";
  readonly interrupted: boolean;
  readonly candidate: RuntimeProof;
  readonly fallback: RuntimeProof;
  readonly unprovedSnapshotReady?: boolean;
  readonly acceptUnprovedSnapshot?: boolean;
  readonly operationFailure?: string;
  readonly operationFailurePath?: string;
}

export type PendingUpdateDecision =
  | { readonly action: "stop" | "accept" | "capture" | "resume" | "commit" }
  | {
      readonly action: "park";
      readonly reason: string;
      readonly path?: string;
      readonly acceptUnprovedSnapshot?: true;
    }
  | {
      readonly action: "abandon" | "restore" | "select-fallback";
      readonly reason: string;
    };

export interface ActiveServiceStartFacts {
  readonly phase: "start";
  readonly stopped: boolean;
  readonly serving: boolean;
  readonly selection: "matches" | "changed" | "unreadable";
  readonly layout: ServiceUpdateLayout;
  readonly update: "pending" | "settled";
  readonly fence?:
    | { readonly kind: "absent" | "matching" | "own-other-update" | "foreign" }
    | { readonly kind: "unreadable"; readonly path?: string | undefined };
  readonly runtime?: RuntimeProof;
  readonly blockage?: string;
}

type ActiveServiceStartDecision =
  | { readonly action: "stop" }
  | { readonly action: "wait" }
  | { readonly action: "pending" }
  | Extract<PendingUpdateDecision, { readonly action: "park" }>
  | { readonly action: "probe"; readonly storeVersion: 1 | 2 }
  | { readonly action: "start"; readonly repoint: boolean };

type UpdateRequestDecision =
  | { readonly action: "stop" | "check" }
  | Extract<PendingUpdateDecision, { readonly action: "park" }>;

type FinishedFenceDecision =
  | { readonly action: "stop" | "skip" | "refuse" }
  | { readonly action: "clear"; readonly purpose: "update" | "terminal-fence" };

export function decidePendingServiceUpdate(facts: UpdateRequestFacts): UpdateRequestDecision;
export function decidePendingServiceUpdate(facts: FinishedFenceFacts): FinishedFenceDecision;
export function decidePendingServiceUpdate(
  facts: ActiveServiceStartFacts,
): ActiveServiceStartDecision;
export function decidePendingServiceUpdate(facts: PendingUpdateFacts): PendingUpdateDecision;
export function decidePendingServiceUpdate(
  facts: PendingUpdateFacts | ActiveServiceStartFacts | UpdateRequestFacts | FinishedFenceFacts,
):
  | PendingUpdateDecision
  | ActiveServiceStartDecision
  | UpdateRequestDecision
  | FinishedFenceDecision {
  if (facts.stopped) return { action: "stop" };
  if (facts.phase === "request") {
    if (facts.pending) return { action: "park", reason: "update-already-pending" };
    return facts.layout === "legacy"
      ? { action: "check" }
      : { action: "park", reason: "self-update-layout-blocked" };
  }
  if (facts.phase === "finished-fence") {
    if (!facts.owned) return { action: "skip" };
    if (facts.layout === "legacy") return { action: "clear", purpose: "update" };
    if (facts.source === "startup") return { action: "skip" };
    return facts.matchesTerminalUpdate
      ? { action: "clear", purpose: "terminal-fence" }
      : { action: "refuse" };
  }
  if (facts.phase === "start") {
    if (!facts.serving) return { action: "park", reason: "service-serving-unproved" };
    if (facts.selection === "unreadable") return { action: "park", reason: "selection-unreadable" };
    if (facts.selection === "changed") return { action: "park", reason: "selection-changed" };
    if (facts.fence?.kind === "unreadable")
      return {
        action: "park",
        reason: "update-fence-unreadable",
        ...(facts.fence.path === undefined ? {} : { path: facts.fence.path }),
      };
    if (facts.fence?.kind === "foreign" || facts.fence?.kind === "own-other-update")
      return { action: "park", reason: "service_update_pending" };
    if (facts.blockage === "waiting-disk-space") return { action: "wait" };
    if (facts.blockage !== undefined) return { action: "park", reason: facts.blockage };
    if (facts.update === "pending")
      return facts.layout === "legacy"
        ? { action: "pending" }
        : { action: "park", reason: "secret-store-maintenance" };
    const storeVersion = facts.layout === "legacy" ? 1 : 2;
    if (facts.runtime === undefined) return { action: "probe", storeVersion };
    if (facts.runtime !== "ready") {
      const preflight = storeVersion === 1 ? "active-preflight" : "active-v2-preflight";
      return { action: "park", reason: `${preflight}-${facts.runtime}` };
    }
    return { action: "start", repoint: storeVersion === 1 };
  }
  if (!facts.selectionMatches) return { action: "park", reason: "selection-changed" };
  if (!facts.admission.ok) return { action: "park", reason: facts.admission.reason };
  if (facts.operationFailure !== undefined)
    return {
      action: "park",
      reason: facts.operationFailure,
      ...(facts.operationFailurePath === undefined ? {} : { path: facts.operationFailurePath }),
    };
  if (facts.phase === "post-capture") {
    if (facts.snapshot !== "matches" || facts.interrupted)
      return { action: "park", reason: "snapshot-unproved" };
    return facts.candidate === "ready"
      ? { action: "resume" }
      : { action: "park", reason: "candidate-runtime-changed" };
  }
  if (facts.phase === "post-restore") {
    return facts.fallback === "ready" && facts.database === "regular"
      ? { action: "select-fallback", reason: "restored-snapshot" }
      : { action: "park", reason: "fallback-preflight-blocked" };
  }
  const unprovedSnapshotCanBeAccepted =
    facts.snapshot === "unproved" &&
    (facts.fallback !== "ready" || facts.interrupted) &&
    facts.unprovedSnapshotReady === true;
  const snapshotUnproved = {
    action: "park",
    reason: "snapshot-unproved",
    ...(unprovedSnapshotCanBeAccepted ? { acceptUnprovedSnapshot: true as const } : {}),
  } as const;
  if (facts.interrupted && facts.snapshot === "different-image") {
    return { action: "park", reason: "database-image-changed" };
  }
  if (facts.phase === "operator-abandon") {
    if (facts.database === "unsafe" || (facts.database === "missing" && !facts.interrupted)) {
      return { action: "park", reason: "database-target-unproved" };
    }
    if (facts.acceptUnprovedSnapshot) {
      if (facts.snapshot === "different-image") {
        return { action: "park", reason: "database-image-changed" };
      }
      if (!unprovedSnapshotCanBeAccepted) {
        return {
          action: "park",
          reason:
            !facts.interrupted && facts.fallback === "ready" && facts.snapshot === "unproved"
              ? "live-database-compatible"
              : "snapshot-not-eligible",
        };
      }
      return { action: "restore", reason: "update-abandoned" };
    }
    if (unprovedSnapshotCanBeAccepted || (facts.interrupted && facts.snapshot !== "matches"))
      return snapshotUnproved;
    if (facts.fallback !== "ready") return { action: "park", reason: "fallback-preflight-blocked" };
    return {
      action: facts.snapshot === "matches" ? "restore" : "select-fallback",
      reason: "update-abandoned",
    };
  }
  if (facts.snapshot === "different-image") {
    return { action: "abandon", reason: "database-image-changed" };
  }
  if (facts.database !== "regular" && !(facts.database === "missing" && facts.interrupted)) {
    return { action: "park", reason: "database-target-unproved" };
  }
  if (facts.snapshot === "unproved" || (facts.interrupted && facts.snapshot !== "matches")) {
    return snapshotUnproved;
  }
  if (facts.phase === "commit") {
    return facts.snapshot === "matches" && !facts.interrupted
      ? { action: "commit" }
      : { action: "park", reason: "snapshot-unproved" };
  }
  if (facts.fallback !== "ready") return { action: "park", reason: "fallback-preflight-blocked" };
  if (facts.phase === "trial" || facts.phase === "rollback") {
    const reason = facts.interrupted
      ? "rollback-interrupted"
      : facts.phase === "rollback"
        ? "trial-failed"
        : facts.candidate === "missing"
          ? "target-runtime-missing"
          : undefined;
    if (reason !== undefined) {
      return { action: facts.snapshot === "matches" ? "restore" : "select-fallback", reason };
    }
  }
  if (facts.interrupted) return { action: "park", reason: "rollback-interrupted" };
  if (facts.candidate !== "ready") return { action: "park", reason: "candidate-preflight-blocked" };
  if (facts.phase === "accept") return { action: "accept" };
  return { action: facts.snapshot === "matches" ? "resume" : "capture" };
}
