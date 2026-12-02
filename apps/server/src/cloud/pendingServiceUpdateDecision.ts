type RuntimeProof = "ready" | "missing" | "blocked";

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

export function decidePendingServiceUpdate(facts: PendingUpdateFacts): PendingUpdateDecision {
  if (facts.stopped) return { action: "stop" };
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
