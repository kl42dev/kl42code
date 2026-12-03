import { expect, it } from "vite-plus/test";

import {
  decidePendingServiceUpdate,
  SERVICE_CONVERSION_PHASES,
  type ActiveServiceStartFacts,
  type PendingUpdateFacts,
} from "./pendingServiceUpdateDecision.ts";

const ready = {
  phase: "trial",
  stopped: false,
  selectionMatches: true,
  admission: { ok: true },
  database: "regular",
  snapshot: "absent",
  interrupted: false,
  candidate: "ready",
  fallback: "ready",
} satisfies PendingUpdateFacts;

it.each(SERVICE_CONVERSION_PHASES)(
  "parks an update during %s even with two capable runtimes",
  (layout) => {
    expect(
      decidePendingServiceUpdate({
        phase: "layout",
        stopped: false,
        layout,
        candidate: "ready",
        fallback: "ready",
      }),
    ).toEqual({ action: "park", reason: "layout_recovery" });
  },
);

it.each([
  { layout: "unproved", candidate: "ready", fallback: "ready", reason: "secret-store-maintenance" },
  {
    layout: "stable-sealed",
    candidate: "ready",
    fallback: "blocked",
    reason: "sealed-fallback-unproved",
  },
  {
    layout: "stable-sealed",
    candidate: "blocked",
    fallback: "ready",
    reason: "sealed-candidate-unproved",
  },
] as const)(
  "parks $layout with candidate $candidate and fallback $fallback",
  ({ reason, ...facts }) => {
    expect(
      decidePendingServiceUpdate({
        phase: "layout",
        stopped: false,
        ...facts,
      }),
    ).toEqual({ action: "park", reason });
  },
);

it.each([
  ["Stop", { stopped: true, selectionMatches: false }, { action: "stop" }],
  [
    "a queued selection writer won",
    { selectionMatches: false },
    { action: "park", reason: "selection-changed" },
  ],
  [
    "layout refusal with no snapshot",
    { admission: { ok: false, reason: "restore_journal" }, candidate: "missing" },
    { action: "park", reason: "restore_journal" },
  ],
  [
    "a new rollback into a dangling target",
    { phase: "rollback", database: "missing", snapshot: "matches" },
    { action: "park", reason: "database-target-unproved" },
  ],
  [
    "a bound interrupted rollback into its missing target",
    { database: "missing", interrupted: true, snapshot: "matches" },
    { action: "restore", reason: "rollback-interrupted" },
  ],
  [
    "interrupted rollback without a snapshot",
    { interrupted: true },
    { action: "park", reason: "snapshot-unproved" },
  ],
  [
    "unsafe target or sidecars",
    { database: "unsafe", interrupted: true, snapshot: "matches" },
    { action: "park", reason: "database-target-unproved" },
  ],
  [
    "an unproved older snapshot",
    { snapshot: "unproved", candidate: "missing" },
    { action: "park", reason: "snapshot-unproved" },
  ],
  [
    "a restore replaced the captured image",
    { snapshot: "different-image" },
    { action: "abandon", reason: "database-image-changed" },
  ],
  [
    "an interrupted restore whose image no longer matches",
    { snapshot: "different-image", interrupted: true },
    { action: "park", reason: "database-image-changed" },
  ],
  [
    "cold interrupted unproved restore with a missing target",
    { database: "missing", snapshot: "unproved", interrupted: true, unprovedSnapshotReady: true },
    { action: "park", reason: "snapshot-unproved", acceptUnprovedSnapshot: true },
  ],
  [
    "plain abandon with an interrupted unproved restore",
    {
      phase: "operator-abandon",
      snapshot: "unproved",
      interrupted: true,
      unprovedSnapshotReady: true,
    },
    { action: "park", reason: "snapshot-unproved", acceptUnprovedSnapshot: true },
  ],
  [
    "explicit abandon finishes an interrupted unproved restore",
    {
      phase: "operator-abandon",
      database: "missing",
      snapshot: "unproved",
      interrupted: true,
      unprovedSnapshotReady: true,
      acceptUnprovedSnapshot: true,
    },
    { action: "restore", reason: "update-abandoned" },
  ],
  [
    "plain abandon with an interrupted restore and no usable snapshot",
    { phase: "operator-abandon", snapshot: "unproved", interrupted: true },
    { action: "park", reason: "snapshot-unproved" },
  ],
  [
    "a fenced candidate",
    { candidate: "blocked" },
    { action: "park", reason: "candidate-preflight-blocked" },
  ],
  [
    "an incompatible fallback before trial",
    { fallback: "blocked" },
    { action: "park", reason: "fallback-preflight-blocked" },
  ],
  [
    "an unavailable fallback before trial",
    { fallback: "missing" },
    { action: "park", reason: "fallback-preflight-blocked" },
  ],
  ["cold trial", {}, { action: "capture" }],
  ["resumed trial", { snapshot: "matches" }, { action: "resume" }],
  [
    "missing target and no snapshot",
    { candidate: "missing" },
    { action: "select-fallback", reason: "target-runtime-missing" },
  ],
  [
    "missing target with snapshot",
    { candidate: "missing", snapshot: "matches" },
    { action: "restore", reason: "target-runtime-missing" },
  ],
  [
    "trial failed",
    { phase: "rollback", snapshot: "matches" },
    { action: "restore", reason: "trial-failed" },
  ],
  [
    "backup failed before any trial",
    { phase: "rollback" },
    { action: "select-fallback", reason: "trial-failed" },
  ],
  ["durable acceptance while the child is connected", { phase: "accept" }, { action: "accept" }],
  ["online capture", { phase: "online" }, { action: "capture" }],
  [
    "candidate disappeared before online capture",
    { phase: "online", candidate: "missing" },
    { action: "park", reason: "candidate-preflight-blocked" },
  ],
  ["prepared trial", { phase: "commit", snapshot: "matches" }, { action: "commit" }],
  [
    "prepared trial missing its snapshot",
    { phase: "commit" },
    { action: "park", reason: "snapshot-unproved" },
  ],
  [
    "prepared trial with interrupted rollback",
    { phase: "commit", snapshot: "matches", interrupted: true },
    { action: "park", reason: "snapshot-unproved" },
  ],
  ...(["accept", "online"] as const).map(
    (phase) =>
      [
        `${phase} with interrupted rollback`,
        { phase, snapshot: "matches", interrupted: true },
        { action: "park", reason: "rollback-interrupted" },
      ] as const,
  ),
  [
    "candidate changed after capture",
    { phase: "post-capture", snapshot: "matches", candidate: "blocked" },
    { action: "park", reason: "candidate-runtime-changed" },
  ],
  [
    "fallback changed after restore",
    { phase: "post-restore", fallback: "blocked" },
    { action: "park", reason: "fallback-preflight-blocked" },
  ],
  [
    "operator abandon selects a compatible subsequent image",
    { phase: "operator-abandon", snapshot: "different-image" },
    { action: "select-fallback", reason: "update-abandoned" },
  ],
  [
    "operator abandon refuses an incompatible subsequent image",
    { phase: "operator-abandon", snapshot: "different-image", fallback: "blocked" },
    { action: "park", reason: "fallback-preflight-blocked" },
  ],
  [
    "operator abandon offers an assertion only after the previous runtime rejects the live database",
    {
      phase: "operator-abandon",
      snapshot: "unproved",
      fallback: "blocked",
      unprovedSnapshotReady: true,
    },
    { action: "park", reason: "snapshot-unproved", acceptUnprovedSnapshot: true },
  ],
  [
    "operator abandon restores an unproved snapshot with the explicit assertion",
    {
      phase: "operator-abandon",
      snapshot: "unproved",
      fallback: "blocked",
      unprovedSnapshotReady: true,
      acceptUnprovedSnapshot: true,
    },
    { action: "restore", reason: "update-abandoned" },
  ],
  ...(
    [
      ["a different image", { snapshot: "different-image" }, "database-image-changed"],
      ["a compatible live database", { fallback: "ready" }, "live-database-compatible"],
      ["a missing snapshot", { snapshot: "absent" }, "snapshot-not-eligible"],
      ["a proved snapshot", { snapshot: "matches" }, "snapshot-not-eligible"],
      ["a blocked snapshot", { unprovedSnapshotReady: false }, "snapshot-not-eligible"],
      [
        "an unsafe database path",
        { database: "unsafe", interrupted: true },
        "database-target-unproved",
      ],
      [
        "a missing live database without a restore marker",
        { database: "missing" },
        "database-target-unproved",
      ],
    ] as const
  ).map(
    ([label, facts, reason]) =>
      [
        `operator snapshot assertion refuses ${label}`,
        {
          phase: "operator-abandon",
          snapshot: "unproved",
          fallback: "blocked",
          unprovedSnapshotReady: true,
          acceptUnprovedSnapshot: true,
          ...facts,
        },
        { action: "park", reason },
      ] as const,
  ),
] satisfies ReadonlyArray<
  readonly [string, Partial<PendingUpdateFacts>, ReturnType<typeof decidePendingServiceUpdate>]
>)("decides %s", (_label, facts, expected) => {
  expect(decidePendingServiceUpdate({ ...ready, ...facts })).toEqual(expected);
});

const probeLegacy = { action: "probe", storeVersion: 1 };
const probeCurrent = { action: "probe", storeVersion: 2 };
const beginUpdate = { action: "pending" };
const park = (reason: string) => ({ action: "park", reason });
const maintenance = park("secret-store-maintenance");
const fencePresent = { reason: "service_update_pending" } as const;
const fenceUnreadable = { reason: "update-fence-unreadable", path: "fence" } as const;
const fenced = park(fencePresent.reason);
const unreadable = { ...park(fenceUnreadable.reason), path: fenceUnreadable.path };
const runtimes = [undefined, "ready", "missing", "blocked"] as const;

it.each([
  ["pending", "legacy", undefined, [beginUpdate, beginUpdate, beginUpdate, beginUpdate]],
  ["pending", "legacy", fencePresent, [fenced, fenced, fenced, fenced]],
  ["pending", "legacy", fenceUnreadable, [unreadable, unreadable, unreadable, unreadable]],
  ["pending", "unproved", undefined, [maintenance, maintenance, maintenance, maintenance]],
  ["pending", "unproved", fencePresent, [maintenance, maintenance, maintenance, maintenance]],
  ["pending", "unproved", fenceUnreadable, [maintenance, maintenance, maintenance, maintenance]],
  [
    "settled",
    "legacy",
    undefined,
    [
      probeLegacy,
      { action: "start", repoint: true },
      park("active-preflight-missing"),
      park("active-preflight-blocked"),
    ],
  ],
  ["settled", "legacy", fencePresent, [fenced, fenced, fenced, fenced]],
  ["settled", "legacy", fenceUnreadable, [unreadable, unreadable, unreadable, unreadable]],
  [
    "settled",
    "unproved",
    undefined,
    [
      probeCurrent,
      { action: "start", repoint: false },
      park("active-v2-preflight-missing"),
      park("active-v2-preflight-blocked"),
    ],
  ],
  ["settled", "unproved", fencePresent, [fenced, fenced, fenced, fenced]],
  ["settled", "unproved", fenceUnreadable, [unreadable, unreadable, unreadable, unreadable]],
] satisfies ReadonlyArray<
  readonly [
    ActiveServiceStartFacts["update"],
    ActiveServiceStartFacts["layout"],
    ActiveServiceStartFacts["fence"],
    readonly [object, object, object, object],
  ]
>)("decides startup for %s / %s / %j", (update, layout, fence, expected) => {
  for (const [index, runtime] of runtimes.entries()) {
    expect(
      decidePendingServiceUpdate({
        phase: "start",
        stopped: false,
        serving: true,
        selection: "matches",
        update,
        layout,
        ...(fence === undefined ? {} : { fence }),
        ...(runtime === undefined ? {} : { runtime }),
      }),
    ).toEqual(expected[index]);
  }
});
