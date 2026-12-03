// @effect-diagnostics nodeBuiltinImport:off - Review fixtures construct disposable on-disk layouts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { acquireLayoutLock, SECRET_STORE_LOCK_FILENAME } from "./SecretStoreLock.ts";
import { runSecretStoreTransition } from "./SecretStoreMigration.ts";
import { type IsolatedHomeFixture } from "./secretStoreIsolation.testkit.ts";
import { decodeSecretStoreJournal } from "./secretStoreJournal.ts";

const record = "aaa.bin";
const value = Buffer.from("record fixture");
const scratch = ".record.11111111-2222-4333-8444-555555555555.tmp";
const interruption = new Error("review image cut");

export type ReviewAnswers = readonly [
  admission: string,
  launcher: string,
  startup: string,
  status: string,
  recover: string,
];
type FixturePaths = Pick<IsolatedHomeFixture, "baseDir" | "stateDir">;
type Setup = (fixture: IsolatedHomeFixture) => FixturePaths | void | Promise<FixturePaths | void>;
type ImageId = keyof typeof expected;
type Image = {
  readonly label: string;
  readonly setup: Setup;
  readonly createStateDir: boolean;
  readonly quick: boolean;
  readonly restoreMode?: string;
  readonly expect: (fixture: IsolatedHomeFixture) => ReviewAnswers;
};

function seed(fixture: FixturePaths, mode = 0o700) {
  const directory = NodePath.join(fixture.stateDir, "secrets");
  NodeFS.mkdirSync(directory, { mode });
  NodeFS.chmodSync(directory, mode);
  NodeFS.writeFileSync(NodePath.join(directory, record), value, { mode: 0o600 });
  NodeFS.writeFileSync(NodePath.join(directory, "bbb.bin"), "another fixture", { mode: 0o600 });
}

async function runRaw(fixture: FixturePaths, command: "upgrade" | "downgrade", cut?: string) {
  const lease = acquireLayoutLock(fixture.stateDir, {
    mode: "exclusive",
    busyTimeoutMs: 0,
    createIfMissing: true,
  });
  try {
    await runSecretStoreTransition({
      ...fixture,
      command,
      lease,
      fault: (boundary) => {
        if (boundary === cut) throw interruption;
      },
    });
    if (cut !== undefined) throw new Error(`Missing conversion boundary ${cut}`);
  } catch (cause) {
    if (cause !== interruption) throw cause;
  } finally {
    lease.release();
  }
}

function opIdOf(stateDir: string) {
  const journal = decodeSecretStoreJournal(
    NodeFS.readFileSync(NodePath.join(stateDir, "secret-store-layout.json")),
  );
  if (journal !== null && "operationId" in journal) return journal.operationId;
  if (journal !== null && "cleanupOperationId" in journal) return journal.cleanupOperationId;
  throw new Error("The fixture has no operation ID.");
}

function configuredSpelling(physical: string, variant: string): FixturePaths {
  const baseDir = NodeFS.existsSync(variant) ? variant : physical;
  return { baseDir, stateDir: NodePath.join(baseDir, "userdata") };
}

function ancestorAlias(fixture: IsolatedHomeFixture): FixturePaths {
  const alias = NodePath.join(fixture.fixtureRoot, "ancestor-alias");
  NodeFS.symlinkSync(fixture.fixtureRoot, alias);
  const baseDir = NodePath.join(alias, NodePath.basename(fixture.baseDir));
  return { baseDir, stateDir: NodePath.join(baseDir, "userdata") };
}

async function sealed(fixture: FixturePaths) {
  seed(fixture);
  await runRaw(fixture, "upgrade");
}

async function downgraded(fixture: FixturePaths) {
  await sealed(fixture);
  await runRaw(fixture, "downgrade");
}

function installedStartupFiles(fixture: IsolatedHomeFixture, legacy: boolean) {
  for (const directory of [
    "caches",
    "worktrees",
    "userdata/attachments",
    "userdata/logs/provider",
    "userdata/logs/terminals",
  ])
    NodeFS.mkdirSync(NodePath.join(fixture.baseDir, directory), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(fixture.stateDir, "logs/server.trace.ndjson"), "");
  const owner = NodePath.join(fixture.stateDir, "server-owner.sqlite");
  NodeFS.writeFileSync(owner, "", { mode: 0o644 });
  NodeFS.chmodSync(owner, 0o644);
  if (legacy) {
    NodeFS.writeFileSync(NodePath.join(fixture.stateDir, "statev2.sqlite"), "");
    NodeFS.writeFileSync(NodePath.join(fixture.stateDir, "server-runtime.json"), "{}");
    for (const name of [
      "cloud-link-ed25519-key-pair",
      "mcp-oauth-signing-key",
      "secret-request-salt",
      "server-signing-key",
    ]) {
      NodeFS.writeFileSync(
        NodePath.join(fixture.stateDir, "secrets", `${name}.bin`),
        "legacy record fixture",
        { mode: 0o600 },
      );
    }
  }
}

const currentRuntime = "start the capable runtime";

const legacy: ReviewAnswers = ["admitted", "legacy", "admitted", "legacy", "legacy"];
const markedLegacy: ReviewAnswers = ["admitted", currentRuntime, "admitted", "legacy", "legacy"];
const stableV2: ReviewAnswers = ["admitted", currentRuntime, "admitted", "v2", "v2"];
const refuse = (reason: string): ReviewAnswers => [reason, currentRuntime, reason, reason, reason];
const ownedCleanupRefusal = (reason: string): ReviewAnswers => [
  "layout_recovery",
  currentRuntime,
  reason,
  reason,
  reason,
];
const artifact = refuse("unexpected_artifact");
const badLayout = refuse("unexpected_layout");
const keyMissing = refuse("key_missing");
const keyUnavailable = refuse("key_unavailable");
const marker = refuse("unexpected_marker_temp");
const restore = refuse("restore_journal");
const invalidJournal = refuse("invalid_journal");
const missingImage = refuse("missing_image");
const memberRefusal = (reason: string): ReviewAnswers => [
  "admitted",
  currentRuntime,
  reason,
  reason,
  reason,
];
const transitionRefusal = (reason: string): ReviewAnswers => [
  "layout_recovery",
  currentRuntime,
  "layout_recovery",
  reason,
  reason,
];

const expected = {
  C1: ownedCleanupRefusal("record_corrupt"),
  C2: keyMissing,
  C3: keyMissing,
  C4: badLayout,
  C5: keyUnavailable,
  C6: markedLegacy,
  C7: markedLegacy,
  C8: artifact,
  C9: keyMissing,
  C10: keyUnavailable,
  C11: keyUnavailable,
  C12: refuse("identity_mismatch"),
  C13: ownedCleanupRefusal("unexpected_artifact"),
  C14: ownedCleanupRefusal("manifest_mismatch"),
  C15: ownedCleanupRefusal("unexpected_artifact"),
  C16: keyMissing,
  C17: keyMissing,
  C18: refuse("proof_missing"),
  C19: refuse("identity_mismatch"),
  C20: transitionRefusal("unexpected_artifact"),
  C21: memberRefusal("unexpected_artifact"),
  C22: refuse("unexpected_key_temp"),
  C23: refuse("unexpected_key_temp"),
  T1: artifact,
  T2: artifact,
  T3: artifact,
  T4: artifact,
  T5: refuse("identity_mismatch"),
  T6: refuse("proof_missing"),
  T7: artifact,
  T8: badLayout,
  T9: artifact,
  T10: badLayout,
  T11: artifact,
  T12: artifact,
  T13: badLayout,
  T14: missingImage,
  D1: invalidJournal,
  D2: marker,
  D3: legacy,
  D4: keyUnavailable,
  D5: legacy,
  D6: keyUnavailable,
  D7: refuse("unexpected_key_temp"),
  D8: artifact,
  D9: artifact,
  D10: badLayout,
  D11: badLayout,
  D12: badLayout,
  D13: badLayout,
  D14: memberRefusal("unexpected_artifact"),
  D15: memberRefusal("unexpected_artifact"),
  D16: restore,
  N1: invalidJournal,
  N2: marker,
  N3: badLayout,
  N4: badLayout,
  N5: markedLegacy,
  N6: keyUnavailable,
  N7: keyUnavailable,
  N8: refuse("unexpected_key_temp"),
  N9: artifact,
  N10: artifact,
  N11: artifact,
  N12: memberRefusal("unexpected_artifact"),
  N13: legacy,
  N14: artifact,
  N15: restore,
  N16: legacy,
  L0: legacy,
  L0b: legacy,
  L1: legacy,
  L2: legacy,
  L3: legacy,
  L4: markedLegacy,
  L5: legacy,
  L6: legacy,
  L7: legacy,
  L8: legacy,
  L9: legacy,
  L10: legacy,
  L11: markedLegacy,
  L12: legacy,
  L13: legacy,
  L14: legacy,
  S1: stableV2,
  S2: stableV2,
  S3: stableV2,
  S4: stableV2,
  S5: stableV2,
  S6: stableV2,
  S7: stableV2,
  M: marker,
} as const;

const caseSensitive: Partial<Record<ImageId, ReviewAnswers>> = {
  N1: legacy,
  N2: legacy,
  N3: missingImage,
  N4: missingImage,
  N6: keyMissing,
  N7: keyMissing,
  N8: legacy,
  N9: missingImage,
  N14: legacy,
  N15: legacy,
};

function image(
  label: string,
  setup: Setup,
  options?: { readonly createStateDir?: boolean; readonly quick?: boolean },
): Image {
  const id = label.split(":", 1)[0] as ImageId;
  return {
    label,
    setup,
    createStateDir: options?.createStateDir ?? true,
    quick: options?.quick ?? false,
    expect: (fixture) => {
      const alternate = caseSensitive[id];
      if (alternate === undefined) return expected[id];
      const probe = NodePath.join(fixture.fixtureRoot, "ApfsCaseProbe");
      NodeFS.writeFileSync(probe, "");
      return NodeFS.existsSync(NodePath.join(fixture.fixtureRoot, "apfscaseprobe"))
        ? expected[id]
        : alternate;
    },
  };
}

export const reviewImages = [
  image("L0: absent userdata", () => {}, { createStateDir: false, quick: true }),
  image("L0b: absent userdata through a symlink ancestor", ancestorAlias, {
    createStateDir: false,
    quick: true,
  }),
  image("L1: empty userdata", () => {}, { quick: true }),
  image("L2: private legacy directory with records", seed, { quick: true }),
  image("L3: 0755 legacy directory with records", (f) => seed(f, 0o755), { quick: true }),
  image("L4: downgraded legacy with its retained key", downgraded),
  image(
    "L5: legacy plus an unused key and no marker",
    async (f) => {
      await downgraded(f);
      NodeFS.unlinkSync(NodePath.join(f.stateDir, "secret-store-layout.json"));
    },
    { quick: true },
  ),
  image(
    "L6: legacy plus 0755 private-keys",
    (f) => {
      seed(f);
      const keys = NodePath.join(f.baseDir, "private-keys");
      NodeFS.mkdirSync(keys, { mode: 0o755 });
      NodeFS.chmodSync(keys, 0o755);
    },
    { quick: true },
  ),
  image(
    "L7: legacy plus a corrupt live key",
    (f) => {
      seed(f);
      const keys = NodePath.join(f.baseDir, "private-keys");
      NodeFS.mkdirSync(keys, { mode: 0o700 });
      NodeFS.writeFileSync(NodePath.join(keys, "server-secret-store-key.v1"), "corrupt", {
        mode: 0o600,
      });
    },
    { quick: true },
  ),
  image(
    "L8: 0775 home and state directories",
    (f) => {
      seed(f);
      NodeFS.chmodSync(f.baseDir, 0o775);
      NodeFS.chmodSync(f.stateDir, 0o775);
    },
    { quick: true },
  ),
  image(
    "L9: legacy plus a 0644 ownership file",
    (f) => {
      seed(f);
      const owner = NodePath.join(f.stateDir, "server-owner.sqlite");
      NodeFS.writeFileSync(owner, "", { mode: 0o644 });
      NodeFS.chmodSync(owner, 0o644);
    },
    { quick: true },
  ),
  image(
    "L10: legacy after installed runtime initialization",
    (f) => {
      seed(f);
      installedStartupFiles(f, true);
    },
    { quick: true },
  ),
  image("L11: legacy marker without a line feed", (f) => {
    seed(f);
    NodeFS.writeFileSync(
      NodePath.join(f.stateDir, "secret-store-layout.json"),
      '{"version":1,"phase":"legacy"}',
      { mode: 0o600 },
    );
  }),
  image(
    "L12: legacy with symlinked userdata",
    (f) => {
      seed(f);
      const target = NodePath.join(f.fixtureRoot, "real-userdata");
      NodeFS.renameSync(f.stateDir, target);
      NodeFS.symlinkSync(target, f.stateDir);
    },
    { quick: true },
  ),
  image(
    "L13: case-variant legacy ancestor",
    (f) => {
      const physical = NodePath.join(f.fixtureRoot, "myhome");
      const stateDir = NodePath.join(physical, "userdata");
      NodeFS.mkdirSync(stateDir, { recursive: true });
      seed({ baseDir: physical, stateDir });
      return configuredSpelling(physical, NodePath.join(f.fixtureRoot, "MyHome"));
    },
    { quick: true },
  ),
  image(
    "L14: Unicode-variant legacy ancestor",
    (f) => {
      const physical = NodePath.join(f.fixtureRoot, "cafe\u0301");
      const stateDir = NodePath.join(physical, "userdata");
      NodeFS.mkdirSync(stateDir, { recursive: true });
      seed({ baseDir: physical, stateDir });
      return configuredSpelling(physical, NodePath.join(f.fixtureRoot, "caf\u00e9"));
    },
    { quick: true },
  ),
  image("S1: settled sealed with a lock", sealed),
  image("S2: settled sealed without a lock", async (f) => {
    await sealed(f);
    NodeFS.unlinkSync(NodePath.join(f.stateDir, SECRET_STORE_LOCK_FILENAME));
  }),
  image("S3: sealed plus empty record scratch", async (f) => {
    await sealed(f);
    NodeFS.writeFileSync(NodePath.join(f.stateDir, "secrets-v2", scratch), "", { mode: 0o600 });
  }),
  image("S4: sealed plus a complete unpublished scratch", async (f) => {
    await sealed(f);
    const directory = NodePath.join(f.stateDir, "secrets-v2");
    NodeFS.copyFileSync(NodePath.join(directory, record), NodePath.join(directory, scratch));
  }),
  image("S5: sealed with 0775 home and state directories", async (f) => {
    NodeFS.chmodSync(f.baseDir, 0o775);
    NodeFS.chmodSync(f.stateDir, 0o775);
    await sealed(f);
  }),
  image("S6: sealed after installed runtime hits its fence", async (f) => {
    await sealed(f);
    installedStartupFiles(f, false);
  }),
  image("S7: case-variant sealed ancestor", async (f) => {
    const physical = NodePath.join(f.fixtureRoot, "mysealed");
    const stateDir = NodePath.join(physical, "userdata");
    NodeFS.mkdirSync(stateDir, { recursive: true });
    await sealed({ baseDir: physical, stateDir });
    return configuredSpelling(physical, NodePath.join(f.fixtureRoot, "MySealed"));
  }),
  image("M: keyless first-prepare marker prefix", (f) => {
    seed(f);
    NodeFS.writeFileSync(
      NodePath.join(f.stateDir, "secret-store-layout.json.next"),
      '{"version":1,"phase":"upgrade_prepare","operationId":"11111111-2222-4333-8444-555555555555","keyId":"',
      { mode: 0o600 },
    );
  }),

  image("C1: v2 + corrupt record + owned downgrade_prepare .next", async (f) => {
    await sealed(f);
    await runRaw(f, "downgrade", "downgrade_prepare-marker:after-partial-write");
    NodeFS.writeFileSync(NodePath.join(f.stateDir, "secrets-v2", record), "corrupt", {
      mode: 0o600,
    });
  }),

  image("C2: v2 + missing host key + owned downgrade_prepare .next", async (f) => {
    await sealed(f);
    await runRaw(f, "downgrade", "downgrade_prepare-marker:after-partial-write");
    NodeFS.unlinkSync(NodePath.join(f.baseDir, "private-keys", "server-secret-store-key.v1"));
  }),

  image("C3: v2 + missing host key + owned record scratch", async (f) => {
    await sealed(f);
    NodeFS.writeFileSync(NodePath.join(f.stateDir, "secrets-v2", scratch), "", { mode: 0o600 });
    NodeFS.unlinkSync(NodePath.join(f.baseDir, "private-keys", "server-secret-store-key.v1"));
  }),

  image("C4: v2 + 0755 secrets-v2 + foreign zzz.txt inside secrets-v2", async (f) => {
    await sealed(f);
    NodeFS.writeFileSync(NodePath.join(f.stateDir, "secrets-v2", "zzz.txt"), "x", { mode: 0o600 });
    NodeFS.chmodSync(NodePath.join(f.stateDir, "secrets-v2"), 0o755);
  }),

  image("C5: v2 + 0755 private-keys + foreign key temp inside private-keys", async (f) => {
    await sealed(f);
    NodeFS.writeFileSync(
      NodePath.join(f.baseDir, "private-keys", ".server-secret-store-key.v1.next"),
      "alien",
      { mode: 0o600 },
    );
    NodeFS.chmodSync(NodePath.join(f.baseDir, "private-keys"), 0o755);
  }),

  image("C6: legacy + 0755 private-keys + foreign key temp inside", (f) => {
    seed(f);
    const pk = NodePath.join(f.baseDir, "private-keys");
    NodeFS.mkdirSync(pk, { mode: 0o700 });
    NodeFS.writeFileSync(NodePath.join(pk, ".server-secret-store-key.v1.next"), "alien", {
      mode: 0o600,
    });
    NodeFS.chmodSync(pk, 0o755);
  }),

  image("C7: legacy + 0755 private-keys + owned key temp inside", (f) => {
    seed(f);
    const pk = NodePath.join(f.baseDir, "private-keys");
    NodeFS.mkdirSync(pk, { mode: 0o700 });
    NodeFS.writeFileSync(NodePath.join(pk, ".server-secret-store-key.v1.next"), "T3S", {
      mode: 0o600,
    });
    NodeFS.chmodSync(pk, 0o755);
  }),

  image(
    "C8: legacy + valid key + owned upgrade_prepare .next + stray .secret-store-transition",
    async (f) => {
      seed(f);
      await runRaw(f, "upgrade", "upgrade_prepare-marker:after-partial-write");
      NodeFS.mkdirSync(NodePath.join(f.stateDir, ".secret-store-transition"), { mode: 0o700 });
    },
  ),

  image("C9: v2_cleanup + missing host key (no .next)", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "v2_cleanup:after-rename");
    NodeFS.unlinkSync(NodePath.join(f.baseDir, "private-keys", "server-secret-store-key.v1"));
  }),

  image("C10: v2_cleanup + corrupt host key (no .next)", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "v2_cleanup:after-rename");
    NodeFS.writeFileSync(
      NodePath.join(f.baseDir, "private-keys", "server-secret-store-key.v1"),
      "corrupt",
      { mode: 0o600 },
    );
  }),

  image("C11: v2_cleanup + 0755 private-keys (no .next)", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "v2_cleanup:after-rename");
    NodeFS.chmodSync(NodePath.join(f.baseDir, "private-keys"), 0o755);
  }),

  image("C12: v2_cleanup + replaced v1.previous inode", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "v2_cleanup:after-rename");
    const park = NodePath.join(
      f.stateDir,
      ".secret-store-transition",
      opIdOf(f.stateDir),
      "v1.previous",
    );
    NodeFS.renameSync(park, NodePath.join(f.fixtureRoot, "old-park"));
    NodeFS.mkdirSync(park, { mode: 0o700 });
  }),

  image("C13: v2_cleanup + foreign stray.txt in secrets-v2", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "v2_cleanup:after-rename");
    NodeFS.writeFileSync(NodePath.join(f.stateDir, "secrets-v2", "stray.txt"), "x", {
      mode: 0o600,
    });
  }),

  image("C14: v2_cleanup + tampered v1.previous + owned retirement .next", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "retirement-marker:after-partial-write");
    const park = NodePath.join(
      f.stateDir,
      ".secret-store-transition",
      opIdOf(f.stateDir),
      "v1.previous",
    );
    NodeFS.writeFileSync(NodePath.join(park, record), "tampered", { mode: 0o600 });
  }),

  image("C15: v2_cleanup + owned record scratch in secrets-v2", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "v2_cleanup:after-rename");
    NodeFS.writeFileSync(NodePath.join(f.stateDir, "secrets-v2", scratch), "", { mode: 0o600 });
  }),

  image("C16: legacy_cleanup + missing host key (no .next)", async (f) => {
    await sealed(f);
    await runRaw(f, "downgrade", "legacy_cleanup:after-rename");
    NodeFS.unlinkSync(NodePath.join(f.baseDir, "private-keys", "server-secret-store-key.v1"));
  }),

  image("C17: upgrade_prepare + missing host key", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "upgrade_prepare:after-rename");
    NodeFS.unlinkSync(NodePath.join(f.baseDir, "private-keys", "server-secret-store-key.v1"));
  }),

  image("C18: upgrade_prepare + unbound non-empty v2.next", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "prepare-candidate:before-rename");
    NodeFS.unlinkSync(NodePath.join(f.stateDir, "secret-store-layout.json.next"));
    const cand = NodePath.join(
      f.stateDir,
      ".secret-store-transition",
      opIdOf(f.stateDir),
      "v2.next",
    );
    NodeFS.writeFileSync(NodePath.join(cand, "junk.bin"), "x", { mode: 0o600 });
  }),

  image("C19: upgrade_prepare + replaced v2.next inode", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "prepare-candidate:after-rename");
    const cand = NodePath.join(
      f.stateDir,
      ".secret-store-transition",
      opIdOf(f.stateDir),
      "v2.next",
    );
    NodeFS.renameSync(cand, NodePath.join(f.fixtureRoot, "old-cand"));
    NodeFS.mkdirSync(cand, { mode: 0o700 });
  }),

  image("C20: downgrade_prepare + foreign stray.txt in secrets-v2", async (f) => {
    await sealed(f);
    await runRaw(f, "downgrade", "downgrade_prepare:after-rename");
    NodeFS.writeFileSync(NodePath.join(f.stateDir, "secrets-v2", "stray.txt"), "x", {
      mode: 0o600,
    });
  }),

  image("C21: v2 + 0644 record file in secrets-v2", async (f) => {
    await sealed(f);
    NodeFS.chmodSync(NodePath.join(f.stateDir, "secrets-v2", record), 0o644);
  }),

  image(
    "C22: absent userdata via a symlink ancestor + foreign key temp",
    (f) => {
      const pk = NodePath.join(f.baseDir, "private-keys");
      NodeFS.mkdirSync(pk, { mode: 0o700 });
      NodeFS.writeFileSync(NodePath.join(pk, ".server-secret-store-key.v1.next"), "alien", {
        mode: 0o600,
      });
      return ancestorAlias(f);
    },
    { createStateDir: false },
  ),

  image(
    "C23: v2 + 2-link key file + live key (incomplete key publish? no, stray key temp on v2)",
    async (f) => {
      await sealed(f);
      NodeFS.linkSync(
        NodePath.join(f.baseDir, "private-keys", "server-secret-store-key.v1"),
        NodePath.join(f.baseDir, "private-keys", ".server-secret-store-key.v1.next"),
      );
    },
  ),

  image("T1: legacy + stray .secret-store-transition dir", (f) => {
    seed(f);
    NodeFS.mkdirSync(NodePath.join(f.stateDir, ".secret-store-transition"), { mode: 0o700 });
  }),

  image("T2: v2 + stray .secret-store-transition dir", async (f) => {
    await sealed(f);
    NodeFS.mkdirSync(NodePath.join(f.stateDir, ".secret-store-transition"), { mode: 0o700 });
  }),

  image("T3: upgrade_prepare + extra sibling in .secret-store-transition", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "prepare-operation:after-rename");
    NodeFS.mkdirSync(NodePath.join(f.stateDir, ".secret-store-transition", "extra"), {
      mode: 0o700,
    });
  }),

  image("T4: upgrade_prepare + 0755 .secret-store-transition", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "prepare-operation:after-rename");
    NodeFS.chmodSync(NodePath.join(f.stateDir, ".secret-store-transition"), 0o755);
  }),

  image("T5: upgrade_prepare + replaced opId dir inode", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "prepare-operation:after-rename");
    const op = NodePath.join(f.stateDir, ".secret-store-transition", opIdOf(f.stateDir));
    NodeFS.renameSync(op, NodePath.join(f.fixtureRoot, "old-op"));
    NodeFS.mkdirSync(op, { mode: 0o700 });
  }),

  image("T6: upgrade_prepare + unbound nonempty opId dir", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "prepare-operation:before-rename");
    NodeFS.unlinkSync(NodePath.join(f.stateDir, "secret-store-layout.json.next"));
    const op = NodePath.join(f.stateDir, ".secret-store-transition", opIdOf(f.stateDir));
    NodeFS.mkdirSync(NodePath.join(op, "v2.next"), { mode: 0o700 });
  }),

  image("T7: upgrade_commit + unknown member in opId dir", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "upgrade_commit:after-rename");
    NodeFS.writeFileSync(
      NodePath.join(f.stateDir, ".secret-store-transition", opIdOf(f.stateDir), "extra.txt"),
      "x",
      { mode: 0o600 },
    );
  }),

  image("T8: upgrade_commit + 0755 v2.next", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "upgrade_commit:after-rename");
    NodeFS.chmodSync(
      NodePath.join(f.stateDir, ".secret-store-transition", opIdOf(f.stateDir), "v2.next"),
      0o755,
    );
  }),

  image("T9: upgrade_commit (U6) + 0644 v2.fence stage", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "upgrade-fence:after-sync");
    NodeFS.chmodSync(
      NodePath.join(f.stateDir, ".secret-store-transition", opIdOf(f.stateDir), "v2.fence"),
      0o644,
    );
  }),

  image("T10: v2_cleanup + 0775 v1.previous", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "v2_cleanup:after-rename");
    NodeFS.chmodSync(
      NodePath.join(f.stateDir, ".secret-store-transition", opIdOf(f.stateDir), "v1.previous"),
      0o775,
    );
  }),

  image("T11: downgrade_prepare + 0755 opId dir", async (f) => {
    await sealed(f);
    await runRaw(f, "downgrade", "prepare-operation:after-rename");
    NodeFS.chmodSync(
      NodePath.join(f.stateDir, ".secret-store-transition", opIdOf(f.stateDir)),
      0o755,
    );
  }),

  image(
    "T12: downgrade_commit + truncated v2.fence (partial prefix not allowed in downgrade_commit)",
    async (f) => {
      await sealed(f);
      await runRaw(f, "downgrade", "park-fence:after-rename");
      NodeFS.writeFileSync(
        NodePath.join(f.stateDir, ".secret-store-transition", opIdOf(f.stateDir), "v2.fence"),
        "t3-",
        { mode: 0o600 },
      );
    },
  ),

  image("T13: legacy_cleanup + 0755 v2.previous", async (f) => {
    await sealed(f);
    await runRaw(f, "downgrade", "legacy_cleanup:after-rename");
    NodeFS.chmodSync(
      NodePath.join(f.stateDir, ".secret-store-transition", opIdOf(f.stateDir), "v2.previous"),
      0o755,
    );
  }),

  image("T14: legacy_cleanup + missing v2.fence", async (f) => {
    await sealed(f);
    await runRaw(f, "downgrade", "legacy_cleanup:after-rename");
    NodeFS.unlinkSync(
      NodePath.join(f.stateDir, ".secret-store-transition", opIdOf(f.stateDir), "v2.fence"),
    );
  }),

  image("D1: secret-store-layout.json is a directory", (f) => {
    seed(f);
    NodeFS.mkdirSync(NodePath.join(f.stateDir, "secret-store-layout.json"), { mode: 0o700 });
  }),

  image("D2: secret-store-layout.json.next is a directory", (f) => {
    seed(f);
    NodeFS.mkdirSync(NodePath.join(f.stateDir, "secret-store-layout.json.next"), { mode: 0o700 });
  }),

  image("D3: private-keys is a regular file (on legacy)", (f) => {
    seed(f);
    NodeFS.writeFileSync(NodePath.join(f.baseDir, "private-keys"), "not-a-dir", { mode: 0o600 });
  }),

  image("D4: private-keys is a regular file (on v2)", async (f) => {
    await sealed(f);
    NodeFS.renameSync(
      NodePath.join(f.baseDir, "private-keys"),
      NodePath.join(f.fixtureRoot, "saved-keys"),
    );
    NodeFS.writeFileSync(NodePath.join(f.baseDir, "private-keys"), "not-a-dir", { mode: 0o600 });
  }),

  image("D5: server-secret-store-key.v1 is a directory (on legacy)", (f) => {
    seed(f);
    const pk = NodePath.join(f.baseDir, "private-keys");
    NodeFS.mkdirSync(pk, { mode: 0o700 });
    NodeFS.mkdirSync(NodePath.join(pk, "server-secret-store-key.v1"), { mode: 0o700 });
  }),

  image("D6: server-secret-store-key.v1 is a directory (on v2)", async (f) => {
    await sealed(f);
    const k = NodePath.join(f.baseDir, "private-keys", "server-secret-store-key.v1");
    NodeFS.unlinkSync(k);
    NodeFS.mkdirSync(k, { mode: 0o700 });
  }),

  image("D7: .server-secret-store-key.v1.next is a directory (on legacy)", (f) => {
    seed(f);
    const pk = NodePath.join(f.baseDir, "private-keys");
    NodeFS.mkdirSync(pk, { mode: 0o700 });
    NodeFS.mkdirSync(NodePath.join(pk, ".server-secret-store-key.v1.next"), { mode: 0o700 });
  }),

  image("D8: .secret-store-transition/<opId> is a regular file (upgrade_prepare)", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "upgrade_prepare:after-rename");
    const tr = NodePath.join(f.stateDir, ".secret-store-transition");
    NodeFS.mkdirSync(tr, { mode: 0o700 });
    NodeFS.writeFileSync(NodePath.join(tr, opIdOf(f.stateDir)), "not-a-dir", { mode: 0o600 });
  }),

  image("D9: v2.fence is a directory (upgrade_commit U5)", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "park-v1:after-rename");
    NodeFS.mkdirSync(
      NodePath.join(f.stateDir, ".secret-store-transition", opIdOf(f.stateDir), "v2.fence"),
      { mode: 0o700 },
    );
  }),

  image("D10: v2.next is a regular file (upgrade_commit U3)", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "upgrade_commit:after-rename");
    const p = NodePath.join(f.stateDir, ".secret-store-transition", opIdOf(f.stateDir), "v2.next");
    NodeFS.renameSync(p, NodePath.join(f.fixtureRoot, "saved-candidate"));
    NodeFS.writeFileSync(p, "not-a-dir", { mode: 0o600 });
  }),

  image("D11: userdata/secrets is a regular file (exact fence bytes, on legacy)", (f) => {
    NodeFS.writeFileSync(NodePath.join(f.stateDir, "secrets"), "t3-secret-store-v2\n", {
      mode: 0o600,
    });
  }),

  image("D12: userdata/secrets is a directory (on v2)", async (f) => {
    await sealed(f);
    NodeFS.unlinkSync(NodePath.join(f.stateDir, "secrets"));
    NodeFS.mkdirSync(NodePath.join(f.stateDir, "secrets"), { mode: 0o700 });
  }),

  image("D13: userdata/secrets-v2 is a regular file (on v2)", async (f) => {
    await sealed(f);
    NodeFS.renameSync(
      NodePath.join(f.stateDir, "secrets-v2"),
      NodePath.join(f.fixtureRoot, "saved-v2"),
    );
    NodeFS.writeFileSync(NodePath.join(f.stateDir, "secrets-v2"), "not-a-dir", { mode: 0o600 });
  }),

  image("D14: secrets-v2/.record.<uuid>.tmp is a directory (on v2)", async (f) => {
    await sealed(f);
    NodeFS.mkdirSync(NodePath.join(f.stateDir, "secrets-v2", scratch), { mode: 0o700 });
  }),

  image("D15: secrets-v2/foo.bin is a directory (on v2)", async (f) => {
    await sealed(f);
    NodeFS.mkdirSync(NodePath.join(f.stateDir, "secrets-v2", "foo.bin"), { mode: 0o700 });
  }),

  image("D16: environment-restore-journal.json is a directory", (f) => {
    seed(f);
    NodeFS.mkdirSync(NodePath.join(f.stateDir, "environment-restore-journal.json"), {
      mode: 0o700,
    });
  }),

  image("N1: APFS SECRET-STORE-LAYOUT.JSON (valid legacy JSON)", (f) => {
    seed(f);
    NodeFS.writeFileSync(
      NodePath.join(f.stateDir, "SECRET-STORE-LAYOUT.JSON"),
      '{"version":1,"phase":"legacy"}\n',
      { mode: 0o600 },
    );
  }),

  image("N2: APFS SECRET-STORE-LAYOUT.JSON.NEXT (owned first-prepare bytes)", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "upgrade_prepare-marker:after-partial-write");
    const p = NodePath.join(f.stateDir, "secret-store-layout.json.next");
    const tmp = NodePath.join(f.stateDir, "tmp-rename");
    NodeFS.renameSync(p, tmp);
    NodeFS.renameSync(tmp, NodePath.join(f.stateDir, "SECRET-STORE-LAYOUT.JSON.NEXT"));
  }),

  image("N3: APFS SECRETS-V2 on v2 home", async (f) => {
    await sealed(f);
    const s = NodePath.join(f.stateDir, "secrets-v2");
    const tmp = NodePath.join(f.stateDir, "tmp-v2");
    NodeFS.renameSync(s, tmp);
    NodeFS.renameSync(tmp, NodePath.join(f.stateDir, "SECRETS-V2"));
  }),

  image("N4: APFS SECRETS fence file on v2 home", async (f) => {
    await sealed(f);
    const s = NodePath.join(f.stateDir, "secrets");
    const tmp = NodePath.join(f.stateDir, "tmp-fence");
    NodeFS.renameSync(s, tmp);
    NodeFS.renameSync(tmp, NodePath.join(f.stateDir, "SECRETS"));
  }),

  image("N5: APFS PRIVATE-KEYS on legacy home (with live key)", async (f) => {
    await downgraded(f);
    const pk = NodePath.join(f.baseDir, "private-keys");
    const tmp = NodePath.join(f.baseDir, "tmp-pk");
    NodeFS.renameSync(pk, tmp);
    NodeFS.renameSync(tmp, NodePath.join(f.baseDir, "PRIVATE-KEYS"));
  }),

  image("N6: APFS PRIVATE-KEYS on v2 home", async (f) => {
    await sealed(f);
    const pk = NodePath.join(f.baseDir, "private-keys");
    const tmp = NodePath.join(f.baseDir, "tmp-pk");
    NodeFS.renameSync(pk, tmp);
    NodeFS.renameSync(tmp, NodePath.join(f.baseDir, "PRIVATE-KEYS"));
  }),

  image("N7: APFS SERVER-SECRET-STORE-KEY.V1 on v2 home", async (f) => {
    await sealed(f);
    const k = NodePath.join(f.baseDir, "private-keys", "server-secret-store-key.v1");
    const tmp = NodePath.join(f.baseDir, "private-keys", "tmp-k");
    NodeFS.renameSync(k, tmp);
    NodeFS.renameSync(tmp, NodePath.join(f.baseDir, "private-keys", "SERVER-SECRET-STORE-KEY.V1"));
  }),

  image("N8: APFS .SERVER-SECRET-STORE-KEY.V1.NEXT on legacy home", (f) => {
    seed(f);
    const pk = NodePath.join(f.baseDir, "private-keys");
    NodeFS.mkdirSync(pk, { mode: 0o700 });
    NodeFS.writeFileSync(NodePath.join(pk, ".SERVER-SECRET-STORE-KEY.V1.NEXT"), "T3S", {
      mode: 0o600,
    });
  }),

  image("N9: APFS .SECRET-STORE-TRANSITION on v2_cleanup", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "v2_cleanup:after-rename");
    const tr = NodePath.join(f.stateDir, ".secret-store-transition");
    const tmp = NodePath.join(f.stateDir, "tmp-tr");
    NodeFS.renameSync(tr, tmp);
    NodeFS.renameSync(tmp, NodePath.join(f.stateDir, ".SECRET-STORE-TRANSITION"));
  }),

  image("N10: APFS uppercase <OPID> inside .secret-store-transition (v2_cleanup)", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "v2_cleanup:after-rename");
    const id = opIdOf(f.stateDir);
    const tr = NodePath.join(f.stateDir, ".secret-store-transition");
    const tmp = NodePath.join(tr, "tmp-op");
    NodeFS.renameSync(NodePath.join(tr, id), tmp);
    NodeFS.renameSync(tmp, NodePath.join(tr, id.toUpperCase()));
  }),

  image("N11: APFS V1.PREVIOUS inside opId (v2_cleanup)", async (f) => {
    seed(f);
    await runRaw(f, "upgrade", "v2_cleanup:after-rename");
    const op = NodePath.join(f.stateDir, ".secret-store-transition", opIdOf(f.stateDir));
    const tmp = NodePath.join(op, "tmp-p");
    NodeFS.renameSync(NodePath.join(op, "v1.previous"), tmp);
    NodeFS.renameSync(tmp, NodePath.join(op, "V1.PREVIOUS"));
  }),

  image("N12: APFS .RECORD.<uuid>.tmp in secrets-v2", async (f) => {
    await sealed(f);
    NodeFS.writeFileSync(
      NodePath.join(f.stateDir, "secrets-v2", ".RECORD.11111111-2222-4333-8444-555555555555.tmp"),
      "",
      { mode: 0o600 },
    );
  }),

  image("N13: APFS long-s \u017fecrets dir on legacy", (f) => {
    NodeFS.mkdirSync(NodePath.join(f.stateDir, "\u017fecrets"), { mode: 0o700 });
  }),

  image("N14: APFS .SECRET-MIGRATE dir on legacy", (f) => {
    seed(f);
    NodeFS.mkdirSync(NodePath.join(f.stateDir, ".SECRET-MIGRATE"), { mode: 0o700 });
  }),

  image("N15: APFS ENVIRONMENT-RESTORE-JOURNAL.JSON on legacy", (f) => {
    seed(f);
    NodeFS.writeFileSync(NodePath.join(f.stateDir, "ENVIRONMENT-RESTORE-JOURNAL.JSON"), "{}", {
      mode: 0o600,
    });
  }),

  image("N16: NFD vs NFC ancestor dir on healthy legacy home", (f) => {
    const subNfd = NodePath.join(f.fixtureRoot, "cafe\u0301");
    const stateNfd = NodePath.join(subNfd, "userdata");
    NodeFS.mkdirSync(NodePath.join(stateNfd, "secrets"), { recursive: true, mode: 0o700 });
    NodeFS.writeFileSync(NodePath.join(stateNfd, "secrets", record), value, { mode: 0o600 });
    const subNfc = NodePath.join(f.fixtureRoot, "caf\u00e9");
    return configuredSpelling(subNfd, subNfc);
  }),
] as const;

function reviewBaseLink(fixture: IsolatedHomeFixture): FixturePaths {
  const baseDir = NodePath.join(fixture.fixtureRoot, "base-link");
  NodeFS.symlinkSync(fixture.baseDir, baseDir);
  return { baseDir, stateDir: NodePath.join(baseDir, "userdata") };
}

function reviewStateLink(fixture: IsolatedHomeFixture, target: string) {
  NodeFS.rmdirSync(fixture.stateDir);
  NodeFS.symlinkSync(target, fixture.stateDir);
}

function reviewLegacyMarker(stateDir: string) {
  NodeFS.writeFileSync(
    NodePath.join(stateDir, "secret-store-layout.json"),
    '{"version":1,"phase":"legacy"}\n',
    { mode: 0o600 },
  );
}

function reviewUppercaseState(fixture: IsolatedHomeFixture) {
  const temporary = NodePath.join(fixture.baseDir, "temp-userdata");
  NodeFS.renameSync(fixture.stateDir, temporary);
  NodeFS.renameSync(temporary, NodePath.join(fixture.baseDir, "USERDATA"));
}

export const fourthReviewPaths: ReadonlyArray<{
  readonly label: string;
  readonly setup: Setup;
  readonly caseAlias?: boolean;
  readonly restore?: boolean;
}> = [
  {
    label: "Q2-A1: base symlink to a sealed home",
    setup: async (f) => {
      await sealed(f);
      return reviewBaseLink(f);
    },
  },
  {
    label: "Q2-A2: base symlink to a sealed home with a corrupt record",
    setup: async (f) => {
      await sealed(f);
      NodeFS.writeFileSync(NodePath.join(f.stateDir, "secrets-v2", record), "corrupt", {
        mode: 0o600,
      });
      return reviewBaseLink(f);
    },
  },
  {
    label: "Q2-B1: userdata symlink to a marked legacy store",
    setup: (f) => {
      const target = NodePath.join(f.fixtureRoot, "real-userdata");
      NodeFS.mkdirSync(target);
      seed({ baseDir: f.fixtureRoot, stateDir: target });
      reviewLegacyMarker(target);
      reviewStateLink(f, target);
    },
  },
  {
    label: "Q2-B2: userdata symlink to an interrupted restore",
    restore: true,
    setup: (f) => {
      const target = NodePath.join(f.fixtureRoot, "real-userdata");
      NodeFS.mkdirSync(target);
      NodeFS.writeFileSync(NodePath.join(target, "environment-restore-journal.json"), "{}");
      reviewStateLink(f, target);
    },
  },
  {
    label: "Q2-B3: userdata symlink with a foreign key temp in the configured base",
    setup: (f) => {
      const target = NodePath.join(f.fixtureRoot, "real-userdata");
      NodeFS.mkdirSync(target);
      seed({ baseDir: f.fixtureRoot, stateDir: target });
      reviewStateLink(f, target);
      const keys = NodePath.join(f.baseDir, "private-keys");
      NodeFS.mkdirSync(keys, { mode: 0o700 });
      NodeFS.writeFileSync(NodePath.join(keys, ".server-secret-store-key.v1.next"), "foreign", {
        mode: 0o600,
      });
    },
  },
  {
    label: "Q2-B4: userdata symlink to a different sealed home",
    setup: async (f) => {
      const baseDir = NodePath.join(f.fixtureRoot, "other-home");
      const stateDir = NodePath.join(baseDir, "userdata");
      NodeFS.mkdirSync(stateDir, { recursive: true });
      await sealed({ baseDir, stateDir });
      reviewStateLink(f, stateDir);
    },
  },
  {
    label: "Q2-C1: sealed store in USERDATA",
    caseAlias: true,
    setup: async (f) => {
      await sealed(f);
      reviewUppercaseState(f);
    },
  },
  {
    label: "Q2-C2: marked legacy store in USERDATA",
    caseAlias: true,
    setup: (f) => {
      seed(f);
      reviewLegacyMarker(f.stateDir);
      reviewUppercaseState(f);
    },
  },
];

function fourthImage(
  label: string,
  setup: Setup,
  answers: ReviewAnswers | ((fixture: IsolatedHomeFixture) => ReviewAnswers),
  options?: {
    readonly createStateDir?: boolean;
    readonly quick?: boolean;
    readonly restoreMode?: string;
  },
): Image {
  return {
    label,
    setup,
    createStateDir: options?.createStateDir ?? true,
    quick: options?.quick ?? false,
    ...(options?.restoreMode === undefined ? {} : { restoreMode: options.restoreMode }),
    expect: typeof answers === "function" ? answers : () => answers,
  };
}

function foreignRetiree(fixture: IsolatedHomeFixture, name: string) {
  NodeFS.writeFileSync(
    NodePath.join(
      fixture.stateDir,
      ".secret-store-transition",
      opIdOf(fixture.stateDir),
      name,
      "stray.txt",
    ),
    "fixture",
    { mode: 0o600 },
  );
}

export const fourthReviewImages: ReadonlyArray<Image> = [
  ...fourthReviewPaths.map((row) =>
    fourthImage(row.label, row.setup, (fixture) =>
      row.caseAlias && !NodeFS.existsSync(fixture.stateDir)
        ? legacy
        : refuse(row.restore ? "restore_journal" : "unsafe_home"),
    ),
  ),
  fourthImage(
    "Q2-C3: untouched legacy in USERDATA",
    (f) => {
      seed(f);
      reviewUppercaseState(f);
    },
    legacy,
    { quick: true },
  ),
  fourthImage(
    "Q2-D1: 0000 sealed layout marker temp",
    async (f) => {
      await sealed(f);
      const next = NodePath.join(f.stateDir, "secret-store-layout.json.next");
      NodeFS.writeFileSync(next, "fixture", { mode: 0o600 });
      NodeFS.chmodSync(next, 0o000);
    },
    refuse("unreadable_image"),
  ),
  fourthImage(
    "Q2-D2: 0000 sealed record",
    async (f) => {
      await sealed(f);
      NodeFS.chmodSync(NodePath.join(f.stateDir, "secrets-v2", record), 0o000);
    },
    memberRefusal("unreadable_image"),
  ),
  ...([0o775, 0o700] as const).map((mode, index) =>
    fourthImage(
      `Q2-D${index + 3}: legacy mode ${mode.toString(8)} with 0000 private-keys`,
      (f) => {
        seed(f, mode);
        const directory = NodePath.join(f.baseDir, "private-keys");
        NodeFS.mkdirSync(directory, { mode: 0o700 });
        NodeFS.chmodSync(directory, 0o000);
      },
      mode === 0o775 ? refuse("unexpected_layout") : markedLegacy,
      { restoreMode: "private-keys" },
    ),
  ),
  fourthImage(
    "Q2-E1: hard-linked sealed record",
    async (f) => {
      await sealed(f);
      NodeFS.linkSync(
        NodePath.join(f.stateDir, "secrets-v2", record),
        NodePath.join(f.fixtureRoot, "other-link"),
      );
    },
    memberRefusal("unexpected_artifact"),
  ),
  fourthImage(
    "Q2-E2: symlink among sealed records",
    async (f) => {
      await sealed(f);
      const target = NodePath.join(f.fixtureRoot, "target.bin");
      NodeFS.writeFileSync(target, "fixture");
      NodeFS.symlinkSync(target, NodePath.join(f.stateDir, "secrets-v2", "sym.bin"));
    },
    memberRefusal("unexpected_artifact"),
  ),
  fourthImage(
    "Q2-E3: hard-linked fence",
    async (f) => {
      await sealed(f);
      NodeFS.linkSync(
        NodePath.join(f.stateDir, "secrets"),
        NodePath.join(f.fixtureRoot, "fence-link"),
      );
    },
    refuse("unexpected_layout"),
  ),
  fourthImage(
    "Q2-E4: hard-linked layout marker",
    async (f) => {
      await sealed(f);
      NodeFS.linkSync(
        NodePath.join(f.stateDir, "secret-store-layout.json"),
        NodePath.join(f.fixtureRoot, "marker-link"),
      );
    },
    refuse("invalid_journal"),
  ),
  fourthImage(
    "Q2-F1: stray file in parked legacy store",
    async (f) => {
      seed(f);
      await runRaw(f, "upgrade", "v2_cleanup:after-rename");
      foreignRetiree(f, "v1.previous");
    },
    [
      "layout_recovery",
      currentRuntime,
      "unexpected_layout",
      "unexpected_layout",
      "unexpected_layout",
    ],
  ),
  fourthImage(
    "Q2-F2: stray file in bound sealed candidate",
    async (f) => {
      seed(f);
      await runRaw(f, "upgrade", "prepare-candidate:after-rename");
      foreignRetiree(f, "v2.next");
    },
    transitionRefusal("unexpected_artifact"),
  ),
  fourthImage(
    "Q2-F3: stray file in parked sealed store",
    async (f) => {
      await sealed(f);
      await runRaw(f, "downgrade", "legacy_cleanup:after-rename");
      foreignRetiree(f, "v2.previous");
    },
    [
      "layout_recovery",
      currentRuntime,
      "unexpected_layout",
      "unexpected_layout",
      "unexpected_layout",
    ],
  ),
  fourthImage(
    "Q2-F4: retirement temp with a bogus digest",
    async (f) => {
      seed(f);
      await runRaw(f, "upgrade", "retirement-marker:after-partial-write");
      const next = NodePath.join(f.stateDir, "secret-store-layout.json.next");
      NodeFS.writeFileSync(
        next,
        NodeFS.readFileSync(next, "utf8").replace(
          /sha256:[a-f0-9]+/g,
          (digest) => `sha256:${"0".repeat(digest.length - 7)}`,
        ),
        { mode: 0o600 },
      );
    },
    refuse("unexpected_marker_temp"),
  ),
  fourthImage(
    "Q2-G1: marked legacy store mode 0775",
    (f) => {
      seed(f, 0o775);
      reviewLegacyMarker(f.stateDir);
    },
    refuse("unexpected_layout"),
  ),
  fourthImage(
    "Q2-G2: marked legacy with SECRETS",
    (f) => {
      NodeFS.mkdirSync(NodePath.join(f.stateDir, "SECRETS"), { mode: 0o700 });
      reviewLegacyMarker(f.stateDir);
    },
    (f) =>
      NodeFS.existsSync(NodePath.join(f.stateDir, "secrets"))
        ? refuse("unexpected_layout")
        : ["admitted", currentRuntime, "admitted", "legacy", "legacy"],
  ),
  fourthImage(
    "Q2-G3: unrelated private-keys sibling",
    async (f) => {
      await sealed(f);
      NodeFS.writeFileSync(NodePath.join(f.baseDir, "private-keys", "stray.txt"), "fixture", {
        mode: 0o600,
      });
    },
    stableV2,
  ),
  fourthImage(
    "Q2-G4: wide sealed record during downgrade prepare",
    async (f) => {
      await sealed(f);
      await runRaw(f, "downgrade", "downgrade_prepare:after-rename");
      NodeFS.chmodSync(NodePath.join(f.stateDir, "secrets-v2", record), 0o644);
    },
    transitionRefusal("unexpected_artifact"),
  ),
  fourthImage(
    "Q2-G5: file at the configured home",
    (f) => {
      const baseDir = NodePath.join(f.fixtureRoot, "file-base");
      NodeFS.writeFileSync(baseDir, "fixture", { mode: 0o600 });
      return { baseDir, stateDir: NodePath.join(baseDir, "userdata") };
    },
    refuse("unsafe_home"),
    { createStateDir: false },
  ),
  fourthImage(
    "Q2-G6: SQLite alias to an untouched home",
    async (f) => {
      await sealed(f);
      const foreign = NodePath.join(f.fixtureRoot, "other-db-home", "userdata");
      NodeFS.mkdirSync(foreign, { recursive: true });
      const database = NodePath.join(foreign, "statev2.sqlite");
      NodeFS.writeFileSync(database, "", { mode: 0o600 });
      NodeFS.symlinkSync(database, NodePath.join(f.stateDir, "statev2.sqlite"));
    },
    ["admitted", currentRuntime, "admitted", "v2", "unsafe_home"],
  ),
];
