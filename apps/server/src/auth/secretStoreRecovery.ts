export type RecoveryPhase =
  | "absent"
  | "legacy"
  | "v2"
  | "upgrade_prepare"
  | "upgrade_commit"
  | "downgrade_prepare"
  | "downgrade_commit"
  | "legacy_cleanup"
  | "v2_cleanup";

export type RecoveryRefusal =
  | "restore_journal"
  | "invalid_journal"
  | "unexpected_artifact"
  | "unexpected_layout"
  | "unexpected_key_temp"
  | "unexpected_marker_temp"
  | "conflicting_paths"
  | "missing_image"
  | "proof_missing"
  | "identity_mismatch"
  | "manifest_mismatch"
  | "record_corrupt"
  | "key_missing"
  | "key_unavailable"
  | "key_mismatch"
  | "unreadable_image";

export type RecoveryAction =
  | "legacy"
  | "v2"
  | "discard-key-temp"
  | "discard-marker-temp"
  | "abort-upgrade"
  | "publish-v2"
  | "exchange-upgrade"
  | "park-source"
  | "commit-v2"
  | "retire-v1"
  | "finish-v2-cleanup"
  | "abort-downgrade"
  | "stage-clear"
  | "exchange-downgrade"
  | "park-v2"
  | "commit-legacy"
  | "retire-v2"
  | "remove-parked-fence"
  | "finish-legacy-cleanup"
  | { readonly refuse: RecoveryRefusal };

export type ObservedEntry = {
  readonly kind: "absent" | "directory" | "file" | "fence" | "other" | "unreadable";
  readonly identity?: "verified" | "changed";
  readonly digest?: "verified" | "mismatch" | "corrupt";
};

export type RecoveryDisk = {
  readonly depth?: "layout";
  readonly legacy?: ObservedEntry;
  readonly sealed?: ObservedEntry;
  readonly key?: ObservedEntry;
  readonly v2Next?: ObservedEntry;
  readonly v1Next?: ObservedEntry;
  readonly v1Previous?: ObservedEntry;
  readonly v2Previous?: ObservedEntry;
  readonly fenceStage?: ObservedEntry;
  readonly operation?: boolean;
  readonly operationProof?: "changed" | "unbound_nonempty";
  readonly candidateProof?: "changed" | "unbound_nonempty";
  readonly namespace?: "obsolete" | "stray" | "unexpected_members" | "unsafe";
  readonly marker?: "invalid";
  readonly restoreJournal?: "present";
  readonly times?: "mismatch";
  readonly retirement?: "pending" | "complete";
  readonly keyTemp?: "owned" | "foreign";
  readonly markerTemp?: "owned" | "foreign" | "unread";
  readonly recordTemp?: "owned" | "foreign" | "unreadable";
};

type EntryName =
  | "legacy"
  | "sealed"
  | "v2Next"
  | "v1Next"
  | "v1Previous"
  | "v2Previous"
  | "fenceStage";
type Shape = Partial<Record<EntryName, "directory" | "file" | "fence">>;
type Row = readonly [Shape, Exclude<RecoveryAction, object>];

const entryNames: ReadonlyArray<EntryName> = [
  "legacy",
  "sealed",
  "v2Next",
  "v1Next",
  "v1Previous",
  "v2Previous",
  "fenceStage",
];

const legacy = { legacy: "directory" } as const;
const sealed = { legacy: "fence", sealed: "directory" } as const;

const legacyRows: ReadonlyArray<Row> = [
  [{}, "legacy"],
  [legacy, "legacy"],
];

const table: Record<RecoveryPhase, ReadonlyArray<Row>> = {
  absent: legacyRows,
  legacy: legacyRows,
  v2: [[sealed, "v2"]],
  upgrade_prepare: [
    [legacy, "abort-upgrade"],
    [{ ...legacy, v2Next: "directory" }, "abort-upgrade"],
    [{ ...legacy, v2Next: "directory", fenceStage: "file" }, "abort-upgrade"],
    [{ ...legacy, v2Next: "directory", fenceStage: "fence" }, "abort-upgrade"],
  ],
  upgrade_commit: [
    [{ ...legacy, v2Next: "directory", fenceStage: "fence" }, "publish-v2"],
    [{ ...legacy, sealed: "directory", fenceStage: "fence" }, "exchange-upgrade"],
    [{ ...sealed, fenceStage: "directory" }, "park-source"],
    [{ ...sealed, v1Previous: "directory" }, "commit-v2"],
  ],
  v2_cleanup: [
    [{ ...sealed, v1Previous: "directory" }, "retire-v1"],
    [sealed, "finish-v2-cleanup"],
  ],
  downgrade_prepare: [
    [sealed, "abort-downgrade"],
    [{ ...sealed, v1Next: "directory" }, "abort-downgrade"],
  ],
  downgrade_commit: [
    [{ ...sealed, v1Next: "directory" }, "stage-clear"],
    [{ ...sealed, fenceStage: "directory" }, "exchange-downgrade"],
    [{ ...legacy, sealed: "directory", fenceStage: "fence" }, "park-v2"],
    [{ ...legacy, v2Previous: "directory", fenceStage: "fence" }, "commit-legacy"],
  ],
  legacy_cleanup: [
    [{ ...legacy, v2Previous: "directory", fenceStage: "fence" }, "retire-v2"],
    [{ ...legacy, fenceStage: "fence" }, "remove-parked-fence"],
    [legacy, "finish-legacy-cleanup"],
  ],
};

export function localKeyRefusal(entry: ObservedEntry | undefined, required: boolean) {
  if (entry === undefined || entry.kind === "absent") return required ? "key_missing" : undefined;
  if (entry.kind !== "file" || entry.digest !== "verified") return "key_unavailable";
  if (entry.identity !== "verified") return "key_mismatch";
  return undefined;
}

export function decideSecretStoreRecovery(
  phase: RecoveryPhase,
  disk: RecoveryDisk,
): RecoveryAction {
  const entryKind = (name: EntryName) => disk[name]?.kind ?? "absent";
  const present = (name: EntryName) => entryKind(name) !== "absent";
  const unread = (name: EntryName) => disk.depth === "layout" && disk[name] === undefined;
  const settled = phase === "legacy" || phase === "absent" || phase === "v2";
  const legacyPhase = phase === "legacy" || phase === "absent";
  const committed = phase.endsWith("_commit") || phase.endsWith("_cleanup");
  if (disk.restoreJournal === "present") return { refuse: "restore_journal" };
  if (disk.marker === "invalid") return { refuse: "invalid_journal" };
  if (disk.namespace !== undefined || disk.fenceStage?.kind === "other") {
    return { refuse: "unexpected_artifact" };
  }
  if (disk.recordTemp === "foreign") return { refuse: "unexpected_artifact" };
  if (disk.recordTemp === "unreadable") return { refuse: "unreadable_image" };
  if (disk.markerTemp === "foreign") return { refuse: "unexpected_marker_temp" };
  if (disk.operationProof === "changed" || disk.candidateProof === "changed") {
    return { refuse: "identity_mismatch" };
  }
  if (disk.operationProof === "unbound_nonempty" || disk.candidateProof === "unbound_nonempty") {
    return { refuse: "proof_missing" };
  }
  if (disk.times === "mismatch") return { refuse: "manifest_mismatch" };
  if (disk.keyTemp !== undefined && (!legacyPhase || disk.keyTemp === "foreign")) {
    return { refuse: "unexpected_key_temp" };
  }
  if (!legacyPhase && (disk.key !== undefined || disk.depth !== "layout")) {
    const reason = localKeyRefusal(disk.key, true);
    if (reason !== undefined) return { refuse: reason };
  }

  if (
    (present("sealed") && (present("v2Next") || present("v2Previous"))) ||
    (entryKind("legacy") === "directory" && (present("v1Next") || present("v1Previous"))) ||
    (entryKind("legacy") === "fence" &&
      present("fenceStage") &&
      entryKind("fenceStage") !== "directory")
  ) {
    return { refuse: "conflicting_paths" };
  }

  const matched = table[phase].find(([shape]) =>
    entryNames.every((name) => unread(name) || entryKind(name) === (shape[name] ?? "absent")),
  );
  for (const name of entryNames) {
    const entry = disk[name];
    if (entry?.kind === "unreadable") return { refuse: "unreadable_image" };
    if (entry === undefined || entry.kind === "absent") continue;
    if (entry.identity === "changed") return { refuse: "identity_mismatch" };
    if (entry.digest === "corrupt") return { refuse: "record_corrupt" };
    if (entry.digest === "mismatch") return { refuse: "manifest_mismatch" };
    if (
      entry.identity !== "verified" ||
      ((entry.kind === "fence" ||
        (committed && disk.depth !== "layout" && entry.kind === "directory")) &&
        entry.digest !== "verified")
    ) {
      return { refuse: "proof_missing" };
    }
  }
  const hasPrivateEntries = entryNames.slice(2).some(present);
  if (
    phase.endsWith("_commit") &&
    (disk.operation === false || (disk.depth !== "layout" && !disk.operation))
  )
    return { refuse: "missing_image" };
  if ((settled && disk.operation) || (hasPrivateEntries && !disk.operation)) {
    return { refuse: "unexpected_layout" };
  }
  const retiring =
    phase === "v2_cleanup"
      ? "v1Previous"
      : phase === "legacy_cleanup"
        ? "v2Previous"
        : phase === "upgrade_prepare"
          ? "v2Next"
          : phase === "downgrade_prepare"
            ? "v1Next"
            : undefined;
  if (
    retiring !== undefined &&
    !unread(retiring) &&
    !present(retiring) &&
    (phase.endsWith("_cleanup") || disk.retirement === "pending") &&
    disk.retirement !== "complete"
  ) {
    return { refuse: "missing_image" };
  }
  if (matched === undefined) {
    const missingImage = table[phase].some(([shape]) =>
      entryNames.every((name) => !present(name) || entryKind(name) === shape[name]),
    );
    return { refuse: missingImage ? "missing_image" : "unexpected_layout" };
  }
  if (disk.keyTemp === "owned") return "discard-key-temp";
  if (disk.markerTemp === "owned") return "discard-marker-temp";
  return matched[1];
}
