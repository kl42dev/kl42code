import { describe, expect, it } from "@effect/vitest";

import {
  decideSecretStoreRecovery,
  type RecoveryAction,
  type RecoveryDisk,
  type RecoveryPhase,
} from "./secretStoreRecovery.ts";

const directory = { kind: "directory", identity: "verified", digest: "verified" } as const;
const fence = { kind: "fence", identity: "verified", digest: "verified" } as const;
const key = { kind: "file", identity: "verified", digest: "verified" } as const;
const partial = { kind: "directory", identity: "verified" } as const;

const legacy = { legacy: directory };
const sealed = { legacy: fence, sealed: directory, key };
const committedUpgrade = { ...legacy, key, fenceStage: fence, v2Next: directory, operation: true };
const publishedUpgrade = { ...legacy, key, fenceStage: fence, sealed: directory, operation: true };
const parkedUpgrade = { sealed: directory, key, v1Previous: directory, operation: true };
const fencedUpgrade = { ...parkedUpgrade, legacy: fence };

const committedDowngrade = { ...sealed, v1Next: directory, operation: true };
const parkedFence = {
  sealed: directory,
  key,
  v1Next: directory,
  fenceStage: fence,
  operation: true,
} as const;
const publishedDowngrade = {
  ...legacy,
  sealed: directory,
  key,
  fenceStage: fence,
  operation: true,
} as const;
const parkedDowngrade = {
  ...legacy,
  key,
  v2Previous: directory,
  fenceStage: fence,
  operation: true,
} as const;

type RecoveryRow = [
  name: string,
  phase: RecoveryPhase,
  disk: RecoveryDisk,
  deep: RecoveryAction,
  layout?: RecoveryAction,
];
const rows: ReadonlyArray<RecoveryRow> = [
  ["U0 uninitialized", "absent", {}, "legacy"],
  ["U0 stopped before admission", "absent", legacy, "legacy"],
  ["U1 clean source with unused key", "legacy", { ...legacy, key }, "legacy"],
  ["U1 proved unpublished key temp", "absent", { ...legacy, keyTemp: "owned" }, "discard-key-temp"],
  [
    "U1 linked key with temp still present",
    "absent",
    { ...legacy, key, keyTemp: "owned" },
    "discard-key-temp",
  ],
  [
    "U1 foreign key temp",
    "absent",
    { ...legacy, keyTemp: "foreign" },
    { refuse: "unexpected_key_temp" },
  ],
  ["U2 before operation creation", "upgrade_prepare", { ...legacy, key }, "abort-upgrade"],
  [
    "U2 during stage",
    "upgrade_prepare",
    { ...legacy, key, operation: true, v2Next: partial },
    "abort-upgrade",
  ],
  [
    "U2 after stage, before commit publication",
    "upgrade_prepare",
    committedUpgrade,
    "abort-upgrade",
  ],
  [
    "U2 marker still authoritative with proved next",
    "upgrade_prepare",
    { ...committedUpgrade, markerTemp: "owned" },
    "discard-marker-temp",
  ],
  ["U3 candidate synced and intent published", "upgrade_commit", committedUpgrade, "publish-v2"],
  ["U4 verified V2 published", "upgrade_commit", publishedUpgrade, "exchange-upgrade"],
  [
    "U5 real V1 at private fence",
    "upgrade_commit",
    { ...sealed, operation: true, fenceStage: directory },
    "park-source",
  ],
  [
    "U2 partial fence before commit",
    "upgrade_prepare",
    { ...committedUpgrade, fenceStage: { kind: "file", identity: "verified" } },
    "abort-upgrade",
  ],
  [
    "Old U3 missing prepared fence",
    "upgrade_commit",
    { ...committedUpgrade, fenceStage: { kind: "absent" } },
    { refuse: "missing_image" },
  ],
  [
    "Old U4 missing prepared fence",
    "upgrade_commit",
    { ...publishedUpgrade, fenceStage: { kind: "absent" } },
    { refuse: "missing_image" },
  ],
  [
    "U4 lost operation directory",
    "upgrade_commit",
    { ...publishedUpgrade, operation: false },
    { refuse: "missing_image" },
  ],
  [
    "Down 3 lost operation directory",
    "downgrade_commit",
    { ...parkedFence, operation: false },
    { refuse: "missing_image" },
  ],
  ["U5 parked source and no fence", "upgrade_commit", parkedUpgrade, { refuse: "missing_image" }],
  [
    "U6 empty or partial owned fence stage",
    "upgrade_commit",
    { ...parkedUpgrade, fenceStage: { kind: "file", identity: "verified" } },
    { refuse: "unexpected_layout" },
  ],
  [
    "U6 exact staged fence",
    "upgrade_commit",
    { ...parkedUpgrade, fenceStage: fence },
    { refuse: "unexpected_layout" },
  ],
  ["U6 exact published fence", "upgrade_commit", fencedUpgrade, "commit-v2"],
  ["U7 stable with original pending", "v2_cleanup", fencedUpgrade, "retire-v1"],
  [
    "U7 park disappeared before retirement",
    "v2_cleanup",
    { ...sealed, operation: true },
    { refuse: "missing_image" },
  ],
  [
    "U7 cleanup requires live digest",
    "v2_cleanup",
    { ...fencedUpgrade, sealed: { ...directory, digest: "mismatch" } },
    { refuse: "manifest_mismatch" },
  ],
  [
    "U7 cleanup requires original identity",
    "v2_cleanup",
    { ...fencedUpgrade, v1Previous: { ...directory, identity: "changed" } },
    { refuse: "identity_mismatch" },
  ],
  [
    "U8 park removed before operation directory",
    "v2_cleanup",
    { ...sealed, operation: true, retirement: "complete" },
    "finish-v2-cleanup",
  ],
  [
    "U8 operation already removed",
    "v2_cleanup",
    { ...sealed, retirement: "complete" },
    "finish-v2-cleanup",
  ],
  ["U8 clean V2", "v2", sealed, "v2"],
  [
    "Ux old writer alongside park",
    "upgrade_commit",
    { ...parkedUpgrade, legacy: directory },
    { refuse: "conflicting_paths" },
  ],
  [
    "Ux V2 live and stage coexist",
    "upgrade_commit",
    { ...publishedUpgrade, v2Next: directory },
    { refuse: "conflicting_paths" },
  ],
  [
    "Ux wrong key",
    "upgrade_commit",
    { ...committedUpgrade, key: { ...key, identity: "changed" } },
    { refuse: "key_mismatch" },
  ],
  [
    "Ux lost candidate",
    "upgrade_commit",
    { ...legacy, key, operation: true },
    { refuse: "missing_image" },
  ],
  [
    "Ux source rewritten in place",
    "upgrade_commit",
    { ...publishedUpgrade, legacy: { ...directory, digest: "mismatch" } },
    { refuse: "manifest_mismatch" },
  ],
  [
    "Ux target corrupted",
    "upgrade_commit",
    { ...publishedUpgrade, sealed: { ...directory, digest: "corrupt" } },
    { refuse: "record_corrupt" },
  ],
  [
    "Ux unknown name in operation",
    "upgrade_commit",
    { ...fencedUpgrade, namespace: "unexpected_members" },
    { refuse: "unexpected_artifact" },
  ],
  [
    "Ux invalid or unrelated marker temp",
    "upgrade_commit",
    { ...fencedUpgrade, markerTemp: "foreign" },
    { refuse: "unexpected_marker_temp" },
  ],
  [
    "Ux staged and installed fence coexist",
    "upgrade_commit",
    { ...fencedUpgrade, fenceStage: fence },
    { refuse: "conflicting_paths" },
  ],
  [
    "Ux V1 source missing after publication",
    "upgrade_commit",
    { sealed: directory, key, operation: true },
    { refuse: "missing_image" },
  ],
  [
    "Ux fence without a park",
    "upgrade_commit",
    { ...sealed, operation: true },
    { refuse: "missing_image" },
  ],
  [
    "Ux active fence is not exact",
    "v2",
    { ...sealed, legacy: key },
    { refuse: "unexpected_layout" },
  ],
  ["Ux active record directory is gone", "v2", { legacy: fence, key }, { refuse: "missing_image" }],
  [
    "Ux staged path with no published intent",
    "absent",
    { ...legacy, operation: true, v2Next: directory },
    { refuse: "unexpected_layout" },
  ],
  [
    "Ux committed stage never authenticated",
    "upgrade_commit",
    { ...committedUpgrade, v2Next: partial },
    { refuse: "proof_missing" },
    "publish-v2",
  ],
  ["Down 0 stable V2 before downgrade", "v2", sealed, "v2"],
  ["Down 1 before clear staging", "downgrade_prepare", sealed, "abort-downgrade"],
  [
    "Down 1 partial staged V1",
    "downgrade_prepare",
    { ...sealed, operation: true, v1Next: partial },
    "abort-downgrade",
  ],
  [
    "Down 1 old marker still authoritative",
    "downgrade_prepare",
    committedDowngrade,
    "abort-downgrade",
  ],
  ["Down 2 commit before fence park", "downgrade_commit", committedDowngrade, "stage-clear"],
  ["Old Down 3 fence parked", "downgrade_commit", parkedFence, { refuse: "unexpected_layout" }],
  [
    "Down 2 clear candidate at private fence",
    "downgrade_commit",
    { ...sealed, fenceStage: directory, operation: true },
    "exchange-downgrade",
  ],
  ["Down 4 current V1 published", "downgrade_commit", publishedDowngrade, "park-v2"],
  ["Down 5 sealed source parked", "downgrade_commit", parkedDowngrade, "commit-legacy"],
  ["Down 6 stable legacy with sealed park", "legacy_cleanup", parkedDowngrade, "retire-v2"],
  [
    "Down 6 sealed park removed",
    "legacy_cleanup",
    { ...legacy, key, fenceStage: fence, operation: true, retirement: "complete" },
    "remove-parked-fence",
  ],
  [
    "Down 6 operation directory empty",
    "legacy_cleanup",
    { ...legacy, key, operation: true, retirement: "complete" },
    "finish-legacy-cleanup",
  ],
  [
    "Down 6 operation gone",
    "legacy_cleanup",
    { ...legacy, key, retirement: "complete" },
    "finish-legacy-cleanup",
  ],
  ["Down 6 clean legacy", "legacy", { ...legacy, key }, "legacy"],
  [
    "Down conflict legacy already exists beside candidate",
    "downgrade_commit",
    { ...parkedFence, legacy: directory },
    { refuse: "conflicting_paths" },
  ],
  [
    "Down conflict both sealed locations",
    "downgrade_commit",
    { ...parkedDowngrade, sealed: directory },
    { refuse: "conflicting_paths" },
  ],
  [
    "Down conflict fence both live and parked",
    "downgrade_commit",
    { ...committedDowngrade, fenceStage: fence },
    { refuse: "conflicting_paths" },
  ],
  [
    "Down conflict lost clear stage",
    "downgrade_commit",
    { ...parkedFence, v1Next: { kind: "absent" } },
    { refuse: "missing_image" },
  ],
  [
    "Down conflict key lost",
    "downgrade_commit",
    { ...parkedDowngrade, key: { kind: "absent" } },
    { refuse: "key_missing" },
  ],
  [
    "Down conflict key unreadable",
    "downgrade_commit",
    { ...parkedDowngrade, key: { kind: "unreadable" } },
    { refuse: "key_unavailable" },
  ],
  [
    "Down conflict wrong clear destination",
    "downgrade_commit",
    { ...publishedDowngrade, legacy: { ...directory, identity: "changed" } },
    { refuse: "identity_mismatch" },
  ],
  [
    "Down conflict altered retiree",
    "legacy_cleanup",
    { ...parkedDowngrade, v2Previous: { ...directory, digest: "mismatch" } },
    { refuse: "manifest_mismatch" },
  ],
  [
    "Down conflict missing committed fence",
    "downgrade_commit",
    { ...publishedDowngrade, fenceStage: { kind: "absent" } },
    { refuse: "missing_image" },
  ],
  [
    "Down conflict sealed park with fence still live",
    "downgrade_commit",
    { ...committedDowngrade, sealed: { kind: "absent" }, v2Previous: directory },
    { refuse: "unexpected_layout" },
  ],
  [
    "restore journal takes precedence",
    "upgrade_commit",
    { ...committedUpgrade, restoreJournal: "present" },
    { refuse: "restore_journal" },
  ],
  ["malformed published marker", "absent", { marker: "invalid" }, { refuse: "invalid_journal" }],
  [
    "U4 operation identity changed",
    "upgrade_commit",
    { ...publishedUpgrade, operationProof: "changed" },
    { refuse: "identity_mismatch" },
  ],
  [
    "U2 unbound candidate contains bytes",
    "upgrade_prepare",
    { ...committedUpgrade, candidateProof: "unbound_nonempty" },
    { refuse: "proof_missing" },
  ],
  [
    "U3 matched manifests with different times",
    "upgrade_commit",
    { ...committedUpgrade, times: "mismatch" },
    { refuse: "manifest_mismatch" },
  ],
];

describe("the local conversion interruption table", () => {
  it.each(rows)("%s", (_cut, phase, disk, action, layoutAction = action) => {
    expect(decideSecretStoreRecovery(phase, disk)).toEqual(action);
    if (phase.endsWith("_commit")) {
      const slots = [
        "legacy",
        "sealed",
        "v2Next",
        "v1Next",
        "v1Previous",
        "v2Previous",
        "fenceStage",
      ] as const;
      const layout = Object.fromEntries(
        slots.map((slot) => {
          const entry = disk[slot];
          return [
            slot,
            entry?.kind === "directory" && entry.digest === "verified"
              ? { kind: entry.kind, identity: entry.identity }
              : (entry ?? { kind: "absent" }),
          ];
        }),
      );
      expect(decideSecretStoreRecovery(phase, { ...disk, ...layout, depth: "layout" })).toEqual(
        layoutAction,
      );
    }
  });
});
