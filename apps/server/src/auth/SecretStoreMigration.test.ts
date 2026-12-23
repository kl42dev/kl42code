// @effect-diagnostics nodeBuiltinImport:off - Fault fixtures inspect disposable filesystem images directly.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { cleanLegacySecretsDirectory } from "../secrets/SecretRequests.ts";
import { fixtureCli } from "../cli/secretsStore.testkit.ts";
import {
  readRuntimeCapabilities,
  runtimeCanReadSecretStore,
} from "../cloud/serviceArtifactProbe.ts";
import { readServiceLayout } from "../cloud/serviceLayoutAdmission.ts";
import * as ServerConfig from "../config.ts";
import { holdServerOwnershipLock } from "../serverOwnership.ts";
import * as SkillTreeNative from "../skills/skillTreeNative.ts";
import * as SecretStoreAdmission from "./SecretStoreAdmission.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import { acquireLayoutLocks, reserveStoreWriter } from "./SecretStoreLock.ts";
import { classifySecretStoreLayout } from "./secretStoreLayout.ts";
import {
  openSecretStoreHome,
  SecretStoreDiskError,
  StoreDirectory,
  StoreFile,
} from "./secretStoreFiles.ts";
import {
  fourthReviewImages,
  fourthReviewPaths,
  reviewImages,
} from "./secretStoreReviewImages.testkit.ts";
import {
  finishOwnedSecretStoreCleanup,
  statusSecretStore,
  verifyAdmittedSecretStoreAtStartup,
} from "./SecretStoreMigration.ts";
import * as Migration from "./SecretStoreMigration.ts";
import { admitFixtureConversion, runFixtureTransition } from "./secretStoreConversion.testkit.ts";
import {
  acquireIsolatedHomeFixture,
  makeIsolatedServerConfig,
  type IsolatedHomeFixture,
} from "./secretStoreIsolation.testkit.ts";

const record = "fixture-record.bin";
const alternate = "empty.bin";
const mtime = 1691051445;
const interruption = new Error("fixture interruption");

it.effect("publishes the restored V2 marker and resumes with either marker slot present", () =>
  Effect.gen(function* () {
    const { baseDir, stateDir } = yield* acquireIsolatedHomeFixture("t3-restored-marker-", {
      createStateDir: true,
    });
    const keyId = "01234567-89ab-4cde-8123-456789abcdef";
    const marker = NodePath.join(stateDir, "secret-store-layout.json");
    const next = marker + ".next";
    using home = openSecretStoreHome(baseDir, stateDir);
    expect(() => Migration.publishRestoredV2LayoutMarker(home.state, "invalid")).toThrow();
    expect(NodeFS.existsSync(marker)).toBe(false);
    NodeFS.writeFileSync(next, "partial", { mode: 0o600 });
    Migration.publishRestoredV2LayoutMarker(home.state, keyId);
    expect(NodeFS.readFileSync(marker, "utf8")).toBe(
      JSON.stringify({ version: 1, phase: "v2", keyId }) + "\n",
    );
    expect(NodeFS.existsSync(next)).toBe(false);
    const inode = NodeFS.statSync(marker, { bigint: true }).ino;
    NodeFS.writeFileSync(next, "partial", { mode: 0o600 });
    Migration.publishRestoredV2LayoutMarker(home.state, keyId);
    expect(NodeFS.statSync(marker, { bigint: true }).ino).toBe(inode);
    expect(NodeFS.existsSync(next)).toBe(false);
    expect(() =>
      Migration.publishRestoredV2LayoutMarker(home.state, "11234567-89ab-4cde-8123-456789abcdef"),
    ).toThrow();
    expect(NodeFS.statSync(marker, { bigint: true }).ino).toBe(inode);
  }),
);

it.effect.each([
  ["L13 case-variant legacy ancestor", "myhome", "MyHome", true, false],
  ["L14 Unicode-variant legacy ancestor", "cafe\u0301", "caf\u00e9", true, false],
  ["L0b absent state through a symlink ancestor", "home-fixture", "alias", false, false],
  ["C22 foreign key temp through a symlink ancestor", "home-fixture", "alias", false, true],
] as const)("%s uses the physical home", ([_label, physical, spelling, state, foreign]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-layout-spelling-");
    const ancestor = NodePath.join(fixture.fixtureRoot, physical);
    const alias = NodePath.join(fixture.fixtureRoot, spelling);
    const base = state ? ancestor : NodePath.join(ancestor, "base");
    const baseDir = state ? alias : NodePath.join(alias, "base");
    const stateDir = NodePath.join(baseDir, "userdata");
    NodeFS.mkdirSync(base, { recursive: true, mode: 0o700 });
    if (state) {
      NodeFS.mkdirSync(NodePath.join(base, "userdata", "secrets"), {
        recursive: true,
        mode: 0o700,
      });
      if (!NodeFS.existsSync(baseDir)) return;
    } else {
      NodeFS.symlinkSync(ancestor, alias);
    }
    if (foreign) {
      const directory = NodePath.join(base, "private-keys");
      NodeFS.mkdirSync(directory, { mode: 0o700 });
      NodeFS.writeFileSync(
        NodePath.join(directory, ".server-secret-store-key.v1.next"),
        "foreign",
        {
          mode: 0o600,
        },
      );
    }
    const layout = foreign
      ? { status: "unsafe_layout", reason: "unexpected_key_temp" }
      : { status: "legacy" };
    const admitted = yield* SecretStoreAdmission.checkStableLayoutReadOnly(baseDir, stateDir).pipe(
      Effect.result,
    );
    expect.soft(classifySecretStoreLayout(stateDir)).toEqual(layout);
    expect.soft(readServiceLayout(stateDir)).toBe(foreign ? "unproved" : "legacy");
    expect
      .soft(admitted)
      .toMatchObject(
        foreign
          ? { _tag: "Failure", failure: { reason: "unexpected_key_temp" } }
          : { _tag: "Success" },
      );
    expect((yield* Effect.promise(() => statusSecretStore({ baseDir, stateDir }))).action).toEqual(
      foreign ? { refuse: "unexpected_key_temp" } : "legacy",
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

const layoutImages = [
  // Image, read-only admission, launcher, startup, status, recovery.
  ["legacy", "admitted", "legacy", "admitted", "legacy", "legacy"],
  ["sealed", "admitted", "start the capable runtime", "admitted", "v2", "v2"],
  [
    "corrupt sealed record",
    "admitted",
    "start the capable runtime",
    "record_corrupt",
    "record_corrupt",
    "record_corrupt",
  ],
  [
    "owned first marker",
    "layout_recovery",
    "start the capable runtime",
    "admitted",
    "discard-marker-temp",
    "legacy",
  ],
  [
    "A: wrong-phase cleanup temp",
    "unexpected_marker_temp",
    "start the capable runtime",
    "unexpected_marker_temp",
    "unexpected_marker_temp",
    "unexpected_marker_temp",
  ],
  [
    "B: transition root is a file",
    "unexpected_artifact",
    "start the capable runtime",
    "unexpected_artifact",
    "unexpected_artifact",
    "unexpected_artifact",
  ],
  [
    "C: missing transition root before retirement",
    "missing_image",
    "start the capable runtime",
    "missing_image",
    "missing_image",
    "missing_image",
  ],
  [
    "D: one-link temp beside a live key",
    "unexpected_key_temp",
    "start the capable runtime",
    "unexpected_key_temp",
    "unexpected_key_temp",
    "unexpected_key_temp",
  ],
  ["E: wide key directory on legacy", "admitted", "legacy", "admitted", "legacy", "legacy"],
  ["E2: corrupt key on legacy", "admitted", "legacy", "admitted", "legacy", "legacy"],
  ["F: group-writable legacy store", "admitted", "legacy", "admitted", "legacy", "legacy"],
  ["G: look-alike legacy store", "admitted", "legacy", "admitted", "legacy", "legacy"],
  [
    "H: wide sealed store",
    "unexpected_layout",
    "start the capable runtime",
    "unexpected_layout",
    "unexpected_layout",
    "unexpected_layout",
  ],
  [
    "I: wide live fence",
    "unexpected_layout",
    "start the capable runtime",
    "unexpected_layout",
    "unexpected_layout",
    "unexpected_layout",
  ],
  [
    "J: foreign sealed entry",
    "admitted",
    "start the capable runtime",
    "unexpected_artifact",
    "unexpected_artifact",
    "unexpected_artifact",
  ],
  [
    "K: corrupt record and foreign sealed entry",
    "admitted",
    "start the capable runtime",
    "unexpected_artifact",
    "unexpected_artifact",
    "unexpected_artifact",
  ],
  [
    "L: obsolete transition root",
    "unexpected_artifact",
    "start the capable runtime",
    "unexpected_artifact",
    "unexpected_artifact",
    "unexpected_artifact",
  ],
  [
    "P2-5a: candidate corrupted before commit publication",
    "layout_recovery",
    "start the capable runtime",
    "layout_recovery",
    "unexpected_marker_temp",
    "unexpected_marker_temp",
  ],
  [
    "P2-5b: prepare retirement remainder changed",
    "layout_recovery",
    "start the capable runtime",
    "layout_recovery",
    "manifest_mismatch",
    "manifest_mismatch",
  ],
  [
    "P2-5c: wide marker",
    "invalid_journal",
    "start the capable runtime",
    "invalid_journal",
    "invalid_journal",
    "invalid_journal",
  ],
  [
    "P2-5c: foreign cleanup temp",
    "unexpected_marker_temp",
    "start the capable runtime",
    "unexpected_marker_temp",
    "unexpected_marker_temp",
    "unexpected_marker_temp",
  ],
  [
    "P2-5d: absent state with owned key temp",
    "layout_recovery",
    "start the capable runtime",
    "admitted",
    "discard-key-temp",
    "legacy",
  ],
  [
    "P2-5d: absent state with foreign key temp",
    "unexpected_key_temp",
    "start the capable runtime",
    "unexpected_key_temp",
    "unexpected_key_temp",
    "unexpected_key_temp",
  ],
] as const;

type LayoutImage = (typeof layoutImages)[number][0];

const createLayoutImage = Effect.fn("test.createLayoutImage")(function* (scenario: LayoutImage) {
  const absentState = scenario.startsWith("P2-5d");
  const fixture = yield* acquireIsolatedHomeFixture("t3-layout-agreement-", {
    createBaseDir: true,
    createStateDir: !absentState,
  });
  const legacy = NodePath.join(fixture.stateDir, "secrets");
  const sealed = NodePath.join(fixture.stateDir, "secrets-v2");
  const keys = NodePath.join(fixture.baseDir, "private-keys");
  const marker = NodePath.join(fixture.stateDir, "secret-store-layout.json");
  const transition = NodePath.join(fixture.stateDir, ".secret-store-transition");
  const write = (target: string, value: string) =>
    NodeFS.writeFileSync(target, value, { mode: 0o600 });
  if (!absentState && scenario !== "G: look-alike legacy store") seed(fixture);

  switch (scenario) {
    case "legacy":
      break;
    case "owned first marker":
      expect(yield* run(fixture, "upgrade", "upgrade_prepare-marker:after-partial-write")).toBe(
        interruption,
      );
      break;
    case "A: wrong-phase cleanup temp":
    case "B: transition root is a file":
    case "C: missing transition root before retirement":
    case "P2-5c: foreign cleanup temp":
      expect(yield* run(fixture, "upgrade", "v2_cleanup:after-rename")).toBe(interruption);
      if (scenario === "A: wrong-phase cleanup temp") {
        write(
          `${marker}.next`,
          '{"version":1,"phase":"downgrade_prepare"}ARBITRARY_GARBAGE_PAYLOAD',
        );
      } else if (scenario === "P2-5c: foreign cleanup temp") {
        write(`${marker}.next`, "foreign");
      } else {
        NodeFS.renameSync(transition, NodePath.join(fixture.fixtureRoot, "moved-transition"));
        if (scenario === "B: transition root is a file") write(transition, "foreign");
      }
      break;
    case "D: one-link temp beside a live key":
      expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
      expect(yield* run(fixture, "downgrade")).toMatchObject({ action: "legacy" });
      write(NodePath.join(keys, ".server-secret-store-key.v1.next"), "T3SK");
      break;
    case "E: wide key directory on legacy":
      NodeFS.mkdirSync(keys, { mode: 0o755 });
      break;
    case "E2: corrupt key on legacy":
      NodeFS.mkdirSync(keys, { mode: 0o700 });
      write(NodePath.join(keys, "server-secret-store-key.v1"), "invalid");
      break;
    case "F: group-writable legacy store":
      NodeFS.chmodSync(legacy, 0o775);
      break;
    case "G: look-alike legacy store":
      NodeFS.mkdirSync(NodePath.join(fixture.stateDir, "SECRETS"), { mode: 0o700 });
      break;
    case "sealed":
    case "corrupt sealed record":
    case "H: wide sealed store":
    case "I: wide live fence":
    case "J: foreign sealed entry":
    case "K: corrupt record and foreign sealed entry":
      expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
      if (scenario === "H: wide sealed store") NodeFS.chmodSync(sealed, 0o755);
      if (scenario === "I: wide live fence") NodeFS.chmodSync(legacy, 0o644);
      if (
        scenario === "J: foreign sealed entry" ||
        scenario === "K: corrupt record and foreign sealed entry"
      )
        write(NodePath.join(sealed, "zzz.txt"), "foreign");
      if (
        scenario === "corrupt sealed record" ||
        scenario === "K: corrupt record and foreign sealed entry"
      )
        write(NodePath.join(sealed, record), "corrupt");
      break;
    case "L: obsolete transition root":
      NodeFS.mkdirSync(NodePath.join(fixture.stateDir, ".secret-migrate"), { mode: 0o700 });
      break;
    case "P2-5a: candidate corrupted before commit publication":
    case "P2-5b: prepare retirement remainder changed": {
      expect(yield* run(fixture, "upgrade", "upgrade_commit:before-rename")).toBe(interruption);
      const { operationId } = JSON.parse(NodeFS.readFileSync(marker, "utf8")) as {
        operationId: string;
      };
      if (scenario === "P2-5b: prepare retirement remainder changed") {
        NodeFS.unlinkSync(`${marker}.next`);
        expect(yield* run(fixture, "recover", "retirement-record:after-unlink")).toBe(interruption);
      }
      write(NodePath.join(transition, operationId, "v2.next", record), "changed fixture");
      break;
    }
    case "P2-5c: wide marker":
      NodeFS.writeFileSync(marker, '{"version":1,"phase":"legacy"}\n', { mode: 0o644 });
      break;
    case "P2-5d: absent state with owned key temp":
    case "P2-5d: absent state with foreign key temp":
      NodeFS.mkdirSync(keys, { mode: 0o700 });
      write(
        NodePath.join(keys, ".server-secret-store-key.v1.next"),
        scenario.includes("owned") ? "T3S" : "alien",
      );
      break;
  }
  return fixture;
});

const actionName = (action: Awaited<ReturnType<typeof statusSecretStore>>["action"]) =>
  typeof action === "string" ? action : action.refuse;

const assessLayout = Effect.fn("test.assessSecretStoreLayout")(function* (
  fixture: IsolatedHomeFixture,
  beforeStartup: IsolatedHomeFixture,
) {
  const admission = yield* SecretStoreAdmission.checkStableLayoutReadOnly(
    fixture.baseDir,
    fixture.stateDir,
  ).pipe(Effect.result);
  const quick = readServiceLayout(fixture.stateDir);
  const launcher = (versions: ReadonlyArray<number>) => {
    if (quick === "legacy") return "legacy";
    const reply = readRuntimeCapabilities({
      code: 0,
      stdout: JSON.stringify({ secretStoreReadVersions: versions }),
    });
    return runtimeCanReadSecretStore(reply, 2)
      ? "start the capable runtime"
      : "park: no capable runtime";
  };
  const status = yield* Effect.promise(() => statusSecretStore(fixture));
  const recovered = yield* fixtureCli(fixture).run("recover").pipe(Effect.result);
  const after =
    recovered._tag === "Success"
      ? actionName((yield* Effect.promise(() => statusSecretStore(fixture))).action)
      : /refused \(([^)]+)\)/i.exec(recovered.failure.message)?.[1];
  const startup = yield* Effect.scoped(
    Effect.gen(function* () {
      yield* SecretStoreAdmission.checkStartupLayoutReadOnly(
        beforeStartup.baseDir,
        beforeStartup.stateDir,
      );
      yield* ServerConfig.ensureMinimalStateDirectory(beforeStartup.stateDir);
      yield* holdServerOwnershipLock(NodePath.join(beforeStartup.stateDir, "server-runtime.json"));
      yield* finishOwnedSecretStoreCleanup(beforeStartup);
      const lease = yield* SecretStoreAdmission.acquireLayoutAdmission({
        ...beforeStartup,
        mode: "shared",
        createIfMissing: true,
        busyTimeoutMs: 0,
      });
      yield* verifyAdmittedSecretStoreAtStartup(beforeStartup, lease);
    }),
  ).pipe(Effect.result);
  const answers = [
    admission._tag === "Success" ? "admitted" : admission.failure.reason,
    launcher([1, 2]),
    startup._tag === "Success"
      ? "admitted"
      : "reason" in startup.failure
        ? startup.failure.reason
        : startup.failure._tag,
    actionName(status.action),
    after,
  ];
  return { answers, status, withoutCapableRuntime: launcher([1]) };
});

const layoutTestLayers = Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer);

it.effect.each(layoutImages)("agrees across store entry points for %s", ([scenario, ...expected]) =>
  Effect.gen(function* () {
    const fixture = yield* createLayoutImage(scenario);
    const beforeStartup = yield* createLayoutImage(scenario);
    const { answers, status, withoutCapableRuntime } = yield* assessLayout(fixture, beforeStartup);
    expect(withoutCapableRuntime).toBe(
      expected[1] === "legacy" ? "legacy" : "park: no capable runtime",
    );
    expect(answers).toEqual(expected);
    if (
      scenario === "J: foreign sealed entry" ||
      scenario === "K: corrupt record and foreign sealed entry"
    ) {
      expect(status.phase).toBe("v2");
      expect(status).toHaveProperty("keyId", expect.any(String));
    }
  }).pipe(Effect.provide(layoutTestLayers)),
);

it.effect.each([...reviewImages, ...fourthReviewImages])(
  "review layout agreement for $label",
  (image) =>
    Effect.gen(function* () {
      const make = Effect.gen(function* () {
        const fixture = yield* acquireIsolatedHomeFixture("t3-layout-review-", {
          createBaseDir: true,
          createStateDir: image.createStateDir,
        });
        if (image.restoreMode !== undefined) {
          const name = NodePath.join(fixture.baseDir, image.restoreMode);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (NodeFS.existsSync(name)) NodeFS.chmodSync(name, 0o700);
            }),
          );
        }
        const changed = yield* Effect.promise(async () => image.setup(fixture));
        return { ...fixture, ...changed };
      });
      const fixture = yield* make;
      const beforeStartup = yield* make;
      const expected = image.expect(fixture);
      if (image.quick || /^L[0-9]/.test(image.label)) {
        using native = vi.spyOn(SkillTreeNative, "openSkillTreeNative").mockImplementation(() => {
          throw new SkillTreeNative.SkillTreeNativeError({ call: "load", reason: "unsupported" });
        });
        expect.soft(readServiceLayout(fixture.stateDir)).toBe(image.quick ? "legacy" : "unproved");
        expect.soft(native).not.toHaveBeenCalled();
        expect
          .soft(classifySecretStoreLayout(fixture.stateDir, fixture.baseDir).status)
          .toBe(image.quick ? "legacy" : "unsupported_layout");
        expect.soft(native).toHaveBeenCalledTimes(image.quick ? 0 : 1);
      }
      const { answers, withoutCapableRuntime } = yield* assessLayout(fixture, beforeStartup);
      expect(withoutCapableRuntime).toBe(
        expected[1] === "legacy" ? "legacy" : "park: no capable runtime",
      );
      expect(answers).toEqual(expected);
    }).pipe(Effect.provide(layoutTestLayers)),
);

it.effect.each([
  ["unsafe_home", "unsafe_home"],
  ["unsupported_filesystem", "unsupported_filesystem"],
  ["disk_io", "disk_io"],
  ["disk_full", "disk_full"],
  ["unexpected_artifact", "unsafe_home"],
] as const)("reports a home-open failure %s as %s", ([failure, expected]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-layout-home-error-", {
      createStateDir: true,
    });
    seed(fixture);
    expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
    using _open = vi.spyOn(SkillTreeNative, "openSkillTreeNative").mockImplementation(() => {
      if (failure === "disk_io" || failure === "disk_full") {
        throw Object.assign(new Error("Fixture volume error."), {
          code: failure === "disk_full" ? "ENOSPC" : "EIO",
        });
      }
      throw new SecretStoreDiskError({ reason: failure });
    });
    const admission = yield* Effect.flip(
      SecretStoreAdmission.checkStableLayoutReadOnly(fixture.baseDir, fixture.stateDir),
    );
    expect.soft(admission.reason).toBe(expected);
    const status = yield* Effect.promise(() => statusSecretStore(fixture));
    expect.soft(status.action).toEqual({ refuse: expected });
    const recover = yield* Effect.flip(fixtureCli(fixture).run("recover"));
    expect(recover.message).toContain(`refused (${expected})`);
  }).pipe(Effect.provide(layoutTestLayers)),
);

it.effect("reports a file at the configured home as unsafe_home", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-layout-file-home-");
    const baseDir = NodePath.join(fixture.fixtureRoot, "file-home");
    NodeFS.writeFileSync(baseDir, "fixture");
    const configured = { ...fixture, baseDir, stateDir: NodePath.join(baseDir, "userdata") };
    const admission = yield* Effect.flip(
      SecretStoreAdmission.checkStartupLayoutReadOnly(baseDir, configured.stateDir),
    );
    expect.soft(admission.reason).toBe("unsafe_home");
    expect
      .soft((yield* Effect.promise(() => statusSecretStore(configured))).action)
      .toEqual({ refuse: "unsafe_home" });
    expect((yield* Effect.flip(fixtureCli(configured).run("recover"))).message).toContain(
      "refused (unsafe_home)",
    );
  }).pipe(Effect.provide(layoutTestLayers)),
);

it.effect.each(fourthReviewPaths)("uses the configured home for $label", (image) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-layout-configured-home-", {
      createStateDir: true,
    });
    const configured = { ...fixture, ...(yield* Effect.promise(async () => image.setup(fixture))) };
    if (image.caseAlias && !NodeFS.existsSync(configured.stateDir)) return;
    const admission = yield* SecretStoreAdmission.checkStableLayoutReadOnly(
      configured.baseDir,
      configured.stateDir,
    ).pipe(Effect.result);
    expect.soft(admission._tag).toBe("Failure");
    const lease = acquireLayoutLocks(configured.stateDir, [], {
      mode: "shared",
      busyTimeoutMs: 0,
      createIfMissing: true,
    });
    try {
      expect
        .soft(
          (yield* verifyAdmittedSecretStoreAtStartup(configured, {
            ...lease,
            baseDir: configured.baseDir,
          }).pipe(Effect.result))._tag,
        )
        .toBe("Failure");
    } finally {
      lease.release();
    }
    const status = yield* Effect.promise(() => statusSecretStore(configured));
    expect
      .soft(status.action)
      .toEqual({ refuse: image.restore ? "restore_journal" : "unsafe_home" });
    const recovered = yield* fixtureCli(configured).run("recover").pipe(Effect.result);
    expect.soft(recovered._tag).toBe("Failure");
    if (image.restore && recovered._tag === "Failure") {
      expect(recovered.failure.message).toContain("restore_journal");
    }
  }).pipe(Effect.provide(layoutTestLayers)),
);

it.effect.each([
  "grows during a prefix read",
  "replaces a committed record",
  "adds and removes a listed record",
])("live admission and status skip records while a writer %s", (scenario) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-sealed-record-race-", {
      createStateDir: true,
    });
    seed(fixture);
    expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
    const sealed = NodePath.join(fixture.stateDir, "secrets-v2");
    const committed = NodePath.join(sealed, record);
    const scratchName = ".record.11111111-2222-4333-8444-555555555555.tmp";
    const scratch = NodePath.join(sealed, scratchName);
    const replacement = NodePath.join(fixture.fixtureRoot, "replacement");
    if (scenario === "grows during a prefix read")
      NodeFS.writeFileSync(scratch, "", { mode: 0o600 });
    if (scenario === "replaces a committed record") NodeFS.copyFileSync(committed, replacement);
    const layout = acquireLayoutLocks(fixture.stateDir, [], { mode: "shared", busyTimeoutMs: 0 });
    const reservation = reserveStoreWriter(fixture.stateDir, () => Semaphore.makeUnsafe(1));
    const writer = reservation.acquire();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        writer.release();
        reservation.release();
        layout.release();
      }),
    );
    const readBounded = StoreFile.prototype.readBounded;
    const source = StoreFile.prototype.source;
    const names = StoreDirectory.prototype.names;
    using prefix = vi.spyOn(StoreFile.prototype, "readBounded").mockImplementation(function (
      this: StoreFile,
      ...args
    ) {
      if (this.name === scratchName) NodeFS.appendFileSync(scratch, "T");
      return readBounded.apply(this, args);
    });
    using records = vi.spyOn(StoreFile.prototype, "source").mockImplementation(function (
      this: StoreFile,
    ) {
      if (this.name === record && scenario === "replaces a committed record") {
        NodeFS.renameSync(replacement, committed);
      }
      return source.call(this);
    });
    let listings = 0;
    using _listing = vi.spyOn(StoreDirectory.prototype, "names").mockImplementation(function (
      this: StoreDirectory,
    ) {
      if (!("name" in this.location) || this.location.name !== "secrets-v2")
        return names.call(this);
      listings++;
      if (scenario !== "adds and removes a listed record") return names.call(this);
      const ephemeral = NodePath.join(sealed, "ephemeral.bin");
      NodeFS.copyFileSync(committed, ephemeral);
      const listed = names.call(this);
      NodeFS.unlinkSync(ephemeral);
      return listed;
    });

    const admission = yield* SecretStoreAdmission.checkStableLayoutReadOnly(
      fixture.baseDir,
      fixture.stateDir,
    ).pipe(Effect.result);
    expect.soft(admission._tag).toBe("Success");
    expect.soft(readServiceLayout(fixture.stateDir)).toBe("unproved");
    const status = yield* Effect.promise(() => statusSecretStore(fixture));
    expect.soft(status).toMatchObject({
      phase: "v2",
      action: "v2",
      keyId: expect.any(String),
      recordsUnchecked: true,
    });
    if (scenario === "grows during a prefix read") {
      const messages: string[] = [];
      yield* fixtureCli(fixture)
        .run("status")
        .pipe(
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (message) => messages.push(String(message)),
          }),
        );
      expect(messages.join("\n")).toContain("Records were not checked.");
    }
    expect
      .soft(
        prefix.mock.contexts.some((file) => file instanceof StoreFile && file.name === scratchName),
      )
      .toBe(false);
    expect
      .soft(records.mock.contexts.some((file) => file instanceof StoreFile && file.name === record))
      .toBe(false);
    expect(listings).toBe(0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("read-only admission falls back on a sealed home without a lock", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-no-sealed-lock-", {
      createStateDir: true,
    });
    NodeFS.mkdirSync(NodePath.join(fixture.stateDir, "secrets"), 0o700);
    expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
    const lock = NodePath.join(fixture.stateDir, "secret-store.lock");
    NodeFS.unlinkSync(lock);
    const fallback = yield* SecretStoreAdmission.withManagedHomeAdmission(
      {
        ...fixture,
        busyTimeoutMs: 0,
        createIfMissing: false,
        onLockMissing: Effect.succeed("fallback"),
      },
      () => Effect.die(new Error("The test must use the read-only fallback.")),
    );
    expect(fallback).toBe("fallback");
    expect(NodeFS.existsSync(lock)).toBe(false);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("startup admission refuses a key temp on a stable sealed home", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-sealed-unexpected-key-temp-", {
      createStateDir: true,
    });
    seed(fixture);
    expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
    const scratch = NodePath.join(
      fixture.baseDir,
      "private-keys",
      ".server-secret-store-key.v1.next",
    );
    NodeFS.writeFileSync(scratch, "", { mode: 0o600 });
    const result = yield* SecretStoreAdmission.acquireLayoutAdmission({
      ...fixture,
      mode: "shared",
      createIfMissing: false,
      busyTimeoutMs: 0,
    }).pipe(Effect.flip);
    expect(result.reason).toBe("unexpected_key_temp");
    expect(NodeFS.existsSync(scratch)).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  ["missing operation", "publish-v2:after-rename", "missing_image"],
  ["unproved commit temp", "upgrade_commit:before-rename", "unexpected_marker_temp"],
  ["altered retirement remainder", "upgrade_commit:before-rename", "manifest_mismatch"],
] as const)("status and recovery agree on %s", ([kind, cut, reason]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-observed-refusal-", {
      createStateDir: true,
    });
    seed(fixture);
    expect(yield* run(fixture, "upgrade", cut)).toBe(interruption);
    const marker = NodePath.join(fixture.stateDir, "secret-store-layout.json");
    const { operationId } = JSON.parse(NodeFS.readFileSync(marker, "utf8")) as {
      operationId: string;
    };
    const operation = NodePath.join(fixture.stateDir, ".secret-store-transition", operationId);
    if (kind === "missing operation") {
      NodeFS.renameSync(operation, NodePath.join(fixture.fixtureRoot, "detached-operation"));
    } else {
      if (kind === "altered retirement remainder") {
        NodeFS.unlinkSync(`${marker}.next`);
        expect(yield* run(fixture, "recover", "retirement-record:after-unlink")).toBe(interruption);
      }
      NodeFS.writeFileSync(NodePath.join(operation, "v2.next", record), "changed fixture");
    }
    const originalMarker = NodeFS.readFileSync(marker, "utf8");
    expect(yield* Effect.promise(() => statusSecretStore(fixture))).toMatchObject({
      action: { refuse: reason },
    });
    expect(yield* run(fixture, "recover")).toMatchObject({ reason });
    expect(NodeFS.readFileSync(marker, "utf8")).toBe(originalMarker);
  }),
);

it.effect.each([
  ["T3S", "discard-key-temp"],
  ["foreign", { refuse: "unexpected_key_temp" }],
] as const)("status inspects key scratch on an absent state directory (%s)", ([bytes, action]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-key-without-state-", {
      createBaseDir: true,
    });
    const keys = NodePath.join(fixture.baseDir, "private-keys");
    NodeFS.mkdirSync(keys, { mode: 0o700 });
    const scratch = NodePath.join(keys, ".server-secret-store-key.v1.next");
    NodeFS.writeFileSync(scratch, bytes, { mode: 0o600 });
    expect(yield* Effect.promise(() => statusSecretStore(fixture))).toMatchObject({
      phase: "absent",
      action,
    });
    expect(NodeFS.existsSync(fixture.stateDir)).toBe(false);
    expect(NodeFS.readFileSync(scratch, "utf8")).toBe(bytes);
  }),
);

function seed(fixture: IsolatedHomeFixture) {
  const legacy = NodePath.join(fixture.stateDir, "secrets");
  NodeFS.mkdirSync(legacy, { mode: 0o700 });
  const value = Buffer.from([0x54, 0x33, 0x53, 0x52, 0x02, 0x00, 0xff]);
  NodeFS.writeFileSync(NodePath.join(legacy, record), value, { mode: 0o600 });
  NodeFS.writeFileSync(NodePath.join(legacy, alternate), "", { mode: 0o600 });
  NodeFS.utimesSync(NodePath.join(legacy, record), mtime, mtime);
  return value;
}

function run(
  fixture: IsolatedHomeFixture,
  command: "upgrade" | "downgrade" | "recover",
  cut?: string | number | ((boundary: string) => void),
  trace?: string[],
  signal?: AbortSignal,
) {
  return Effect.promise(async () => {
    const lease = acquireLayoutLocks(fixture.stateDir, [], {
      mode: "exclusive",
      busyTimeoutMs: 0,
      createIfMissing: true,
    });
    try {
      let boundaryIndex = 0;
      return await runFixtureTransition({
        ...fixture,
        command,
        lease,
        ...(signal && { signal }),
        fault: (boundary) => {
          trace?.push(boundary);
          if (typeof cut === "function") cut(boundary);
          const index = boundaryIndex++;
          if (boundary === cut || index === cut) throw interruption;
        },
      });
    } catch (error) {
      return error;
    } finally {
      lease.release();
    }
  });
}

it.effect.each([
  ["upgrade", "upgrade_prepare", "before", "before"],
  ["upgrade", "prepare-operation", "edit prior", "indeterminate"],
  ["upgrade", "upgrade_prepare", "edit key", "indeterminate"],
  ["upgrade", "prepare-candidate", "before", "before"],
  ["upgrade", "upgrade_commit", "after", "moved"],
  ["downgrade", "downgrade_commit", "edit prior", "indeterminate"],
  ["upgrade", "retirement", "edit cursor", "indeterminate"],
  ["upgrade", "publish-v2", "before", "before"],
  ["upgrade", "exchange-upgrade", "after", "swapped"],
  ["upgrade", "exchange-upgrade", "unsupported flag", "before"],
  ["downgrade", "exchange-downgrade", "unsupported", "before"],
  ["downgrade", "exchange-downgrade", "after", "swapped"],
  ["upgrade", "publish-v2", "change mount", "indeterminate"],
  ["upgrade", "exchange-upgrade", "edit prior", "indeterminate"],
  ["upgrade", "publish-v2", "flush", "moved"],
  ["upgrade", "exchange-upgrade", "source flush", "swapped"],
  ["upgrade", "exchange-upgrade", "ambiguous flush", "indeterminate"],
  ["upgrade", "upgrade_commit", "marker flush", "moved"],
  ["upgrade", "publish-v2", "exclusive einval", "before"],
  ["upgrade", "exchange-upgrade", "after einval", "swapped"],
] as const)("reads back %s %s after %s as %s", ([direction, operation, kind, outcome]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-move-result-", { createStateDir: true });
    seed(fixture);
    if (direction === "downgrade")
      expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
    let stage = "",
      injected = false,
      bound: bigint | undefined;
    const marker = NodePath.join(fixture.stateDir, "secret-store-layout.json");
    const unsupported = kind.startsWith("unsupported");
    const syscall =
      unsupported || kind.includes("einval")
        ? "renameat2"
        : kind.includes("flush")
          ? "fsync"
          : "renameat";
    const code =
      kind === "unsupported"
        ? "EOPNOTSUPP"
        : kind === "before" || unsupported || kind.includes("einval")
          ? "EINVAL"
          : "EIO";
    const pair = () => {
      const bytes = NodeFS.readFileSync(marker);
      const journal = JSON.parse(bytes.toString());
      const stage = NodePath.join(
        fixture.stateDir,
        ".secret-store-transition",
        journal.operationId,
        "v2.fence",
      );
      return {
        bytes,
        inodes: [marker, stage, NodePath.join(fixture.stateDir, "secrets")].map(
          (p) => NodeFS.lstatSync(p, { bigint: true }).ino,
        ),
      };
    };
    let beforeExchange: ReturnType<typeof pair> | undefined;
    let attempts = 0;
    const fail = () => {
      injected = true;
      throw new SkillTreeNative.SkillTreeNativeError({
        call: syscall,
        code,
        reason: kind === "unsupported" ? "unsupported" : "io",
      });
    };
    const open = SkillTreeNative.openSkillTreeNative;
    using _native = vi
      .spyOn(SkillTreeNative, "openSkillTreeNative")
      .mockImplementation((...args) => {
        const library = open(...args);
        const n = library.native;
        const { rename, strongSync, storeMount } = n;
        n.rename = (...args) => {
          if (unsupported && (args[1] === "secrets" || args[3] === "secrets")) {
            attempts++;
            expect(args[4]).toBe("exchange");
            beforeExchange = pair();
          }
          if (injected || stage !== operation + ":before-rename" || kind.includes("flush"))
            return rename(...args);
          if (kind === "edit cursor" && !JSON.parse(NodeFS.readFileSync(marker, "utf8")).retirement)
            return rename(...args);
          if (kind === "edit prior" || kind === "edit cursor") NodeFS.appendFileSync(marker, " \n");
          if (kind === "edit key") {
            const path = NodePath.join(
              fixture.baseDir,
              "private-keys",
              "server-secret-store-key.v1",
            );
            const bytes = NodeFS.readFileSync(path);
            try {
              bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
              NodeFS.writeFileSync(path, bytes);
            } finally {
              bytes.fill(0);
            }
          }
          if (kind === "change mount") bound = n.statAt(args[0], args[1])!.ino;
          if (kind === "after" || kind === "after einval") rename(...args);
          fail();
        };
        n.storeMount = (fd) => {
          const facts = storeMount(fd);
          return injected && n.stat(fd).ino === bound
            ? { ...facts, id: facts.id + "-changed" }
            : facts;
        };
        n.strongSync = (fd) => {
          const suffix =
            kind === "marker flush"
              ? "-marker-parent"
              : kind === "source flush"
                ? "-source"
                : "-destination";
          if (
            !injected &&
            kind.includes("flush") &&
            stage === operation + suffix + ":before-sync"
          ) {
            if (kind === "ambiguous flush") NodeFS.appendFileSync(marker, " \n");
            else strongSync(fd);
            fail();
          }
          strongSync(fd);
        };
        return library;
      });
    const result = yield* run(fixture, direction, (step) => {
      stage = step;
    });
    expect(injected).toBe(true);
    if (unsupported) {
      expect(attempts).toBe(1);
      expect(pair()).toEqual(beforeExchange);
    }
    if (kind.startsWith("edit") || kind === "ambiguous flush")
      expect(typeof (yield* Effect.promise(() => statusSecretStore(fixture))).action).toBe(
        "string",
      );
    expect(result).toMatchObject({
      reason: unsupported ? "unsupported_filesystem" : "disk_io",
      outcome,
      detail: expect.stringContaining(syscall + " " + code),
    });
  }),
);

it.effect("proves abstract exchange results against two held entries", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-exchange-proof-", {
      createStateDir: true,
    });
    using home = openSecretStoreHome(fixture.baseDir, fixture.stateDir);
    const dir = home.state;
    using left = dir.directory("left", "private", true)!;
    using right = dir.createFile("right");
    const mount = dir.native.storeMount(dir.fd).id;
    const read = () =>
      Migration.readMoveResult([dir, "left", left], [dir, "right", right], mount, true);
    expect(read()).toBe("before");
    dir.native.rename(dir.fd, "left", dir.fd, "parked", "exclusive");
    expect(read()).toBe("indeterminate");
    dir.native.rename(dir.fd, "right", dir.fd, "left", "exclusive");
    dir.native.rename(dir.fd, "parked", dir.fd, "right", "exclusive");
    expect(read()).toBe("swapped");
  }),
);

it.effect("preserves the base crash image when V1 writes after the commit temp sync", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-crash-readback-", {
      createStateDir: true,
    });
    seed(fixture);
    expect(yield* run(fixture, "upgrade", "upgrade_commit-marker:after-sync")).toBe(interruption);
    const marker = NodePath.join(fixture.stateDir, "secret-store-layout.json");
    const prepare = NodeFS.readFileSync(marker),
      commit = NodeFS.readFileSync(marker + ".next");
    expect(JSON.parse(prepare.toString()).phase).toBe("upgrade_prepare");
    expect(JSON.parse(commit.toString()).phase).toBe("upgrade_commit");
    const path = NodePath.join(fixture.stateDir, "secrets", record);
    const tmp = path + "." + NodeCrypto.randomUUID() + ".tmp";
    const updated = NodeCrypto.randomBytes(17);
    NodeFS.writeFileSync(tmp, updated, { mode: 0o600 });
    NodeFS.chmodSync(tmp, 0o600);
    NodeFS.renameSync(tmp, path);
    NodeFS.chmodSync(path, 0o600);
    expect((yield* Effect.promise(() => statusSecretStore(fixture))).action).toEqual({
      refuse: "unexpected_marker_temp",
    });
    expect((yield* Effect.flip(fixtureCli(fixture).run("recover"))).message).toContain(
      "(unexpected_marker_temp)",
    );
    expect(NodeFS.readFileSync(marker).equals(prepare)).toBe(true);
    expect(NodeFS.readFileSync(marker + ".next").equals(commit)).toBe(true);
    expect(NodeFS.readFileSync(path).equals(updated)).toBe(true);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect.each(["upgrade", "downgrade"] as const)(
  "reports a late %s retirement failure with the unchanged cursor and same-home recovery",
  (direction) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-retirement-result-", {
        createStateDir: true,
      });
      seed(fixture);
      if (direction === "downgrade")
        expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
      const upgrade = direction === "upgrade";
      const phase = upgrade ? "v2_cleanup" : "legacy_cleanup";
      expect(yield* run(fixture, direction, phase + ":after-rename")).toBe(interruption);
      const marker = NodePath.join(fixture.stateDir, "secret-store-layout.json");
      const journal = JSON.parse(NodeFS.readFileSync(marker, "utf8"));
      const parked = NodePath.join(
        fixture.stateDir,
        ".secret-store-transition",
        journal.cleanupOperationId,
        upgrade ? "v1.previous" : "v2.previous",
      );
      const before = NodeFS.readdirSync(parked).toSorted();
      let cursor: Buffer | undefined;
      const open = SkillTreeNative.openSkillTreeNative;
      using _open = vi
        .spyOn(SkillTreeNative, "openSkillTreeNative")
        .mockImplementation((...args) => {
          const library = open(...args);
          const unlink = library.native.unlink;
          library.native.unlink = (...args) => {
            if (cursor === undefined && before.includes(args[1])) {
              cursor = NodeFS.readFileSync(marker);
              throw Object.assign(new Error("/unrelated/location"), {
                code: "EIO",
                syscall: "unlinkat",
              });
            }
            unlink(...args);
          };
          return library;
        });
      const error = yield* Effect.flip(fixtureCli(fixture).run("recover"));
      expect(cursor).toBeDefined();
      expect(JSON.parse(cursor!.toString("utf8"))).toHaveProperty("retirement.digest");
      expect(NodeFS.readFileSync(marker).equals(cursor!)).toBe(true);
      expect(NodeFS.readdirSync(parked).toSorted().join() === before.join()).toBe(true);
      expect(error.message).toContain(upgrade ? "retire-v1" : "retire-v2");
      expect(error.message).toContain("retirement-record:before-unlink unlinkat EIO");
      expect(error.message).toContain("t3 secrets-store recover --base-dir " + fixture.baseDir);
      expect(error.message).toContain("t3 secrets-store status --base-dir " + fixture.baseDir);
      expect(error.message).not.toContain("/unrelated/location");
      expect(error.message.includes(record) || error.message.includes(alternate)).toBe(false);
      yield* fixtureCli(fixture).run("recover");
      expect((yield* Effect.promise(() => statusSecretStore(fixture))).action).toBe(
        upgrade ? "v2" : "legacy",
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect.each(["upgrade", "downgrade"] as const)(
  "reports the retained key and completed owned %s sweep after a staging error",
  (direction) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-sweep-result-", {
        createStateDir: true,
      });
      seed(fixture);
      const upgrade = direction === "upgrade";
      if (!upgrade) expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
      using _admission = admitFixtureConversion(fixture.baseDir);
      const token = "11111111-2222-4333-8444-555555555555.tmp";
      const source = NodePath.join(fixture.stateDir, upgrade ? "secrets" : "secrets-v2");
      const scratch = NodePath.join(source, upgrade ? record + "." + token : ".record." + token);
      NodeFS.writeFileSync(scratch, "", { mode: 0o600 });
      let stage = "",
        injected = false;
      const sync = StoreFile.prototype.sync;
      using _sync = vi.spyOn(StoreFile.prototype, "sync").mockImplementation(function (
        this: StoreFile,
        label,
        fault,
      ) {
        stage = label;
        try {
          sync.call(this, label, fault);
        } finally {
          stage = "";
        }
      });
      const open = SkillTreeNative.openSkillTreeNative;
      using _open = vi
        .spyOn(SkillTreeNative, "openSkillTreeNative")
        .mockImplementation((...args) => {
          const library = open(...args);
          const sync = library.native.strongSync;
          library.native.strongSync = (fd) => {
            if (!injected && stage === direction + "-stage-record") {
              injected = true;
              throw new SkillTreeNative.SkillTreeNativeError({
                call: "fsync",
                reason: "io",
                code: "EIO",
              });
            }
            sync(fd);
          };
          return library;
        });
      const error = yield* Effect.flip(fixtureCli(fixture).run(direction));
      expect(injected).toBe(true);
      expect(NodeFS.existsSync(scratch)).toBe(false);
      expect(error.message).toContain("fsync EIO");
      expect(error.message).toContain("Key retained.");
      expect(error.message).toContain("Owned scratch sweep completed.");
      expect(error.message).toContain("t3 secrets-store recover --base-dir " + fixture.baseDir);
      yield* fixtureCli(fixture).run("recover");
      expect((yield* Effect.promise(() => statusSecretStore(fixture))).action).toBe(
        upgrade ? "legacy" : "v2",
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect.each([
  ["upgrade", "settled"],
  ["downgrade", "settled"],
  ["upgrade", "stop"],
  ["upgrade", "signal before unlink"],
  ["downgrade", "signal after settlement"],
  ["upgrade", "original before cursor"],
  ["upgrade", "original before unlink"],
  ["upgrade", "control before unlink"],
  ["upgrade", "control before park removal"],
  ["downgrade", "control before operation removal"],
  ["upgrade", "control before root removal"],
  ["upgrade", "original at settlement"],
  ["downgrade", "unlink refusal"],
  ["upgrade", "foreign operation"],
  ["upgrade", "changed source"],
  ["upgrade", "different owner"],
] as const)("proves the %s prepare disposition after a native refusal (%s)", ([direction, event]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-prepare-disposition-", {
      createStateDir: true,
    });
    seed(fixture);
    const upgrade = direction === "upgrade";
    if (!upgrade) expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
    const source = NodePath.join(fixture.stateDir, upgrade ? "secrets" : "secrets-v2");
    const scratch = NodePath.join(source, ".record.11111111-2222-4333-8444-555555555555.tmp");
    if (!upgrade) NodeFS.writeFileSync(scratch, "", { mode: 0o600 });
    const marker = NodePath.join(fixture.stateDir, "secret-store-layout.json");
    const open = SkillTreeNative.openSkillTreeNative;
    let stage = "",
      blocked = false,
      interrupted = false,
      opensAfterStop = 0,
      unlinks = 0,
      candidateFlushes = 0;
    // @effect-diagnostics-next-line abortControllerInEffect:off -- The native boundary cancels while the test fiber observes the result.
    const controller = new AbortController();
    const stable = upgrade ? "legacy" : "v2";
    const stableCut = stable + "-marker-parent:after-sync";
    let injectedAt: string | undefined;
    let markerAtCut: Buffer | undefined;
    let directoryAtCut: string | undefined;
    let unlinksAtCut = 0;
    using _open = vi.spyOn(SkillTreeNative, "openSkillTreeNative").mockImplementation((...args) => {
      const library = open(...args);
      const n = library.native;
      const { strongSync, unlink, openRoot } = n;
      n.openRoot = (...args) => {
        if (controller.signal.aborted || (event === "stop" && interrupted)) opensAfterStop++;
        return openRoot(...args);
      };
      n.strongSync = (fd) => {
        if (!blocked && stage === direction + "-stage-record:before-sync") {
          blocked = true;
          if (event === "foreign operation") {
            const { operationId } = JSON.parse(NodeFS.readFileSync(marker, "utf8"));
            NodeFS.writeFileSync(
              NodePath.join(fixture.stateDir, ".secret-store-transition", operationId, "foreign"),
              "",
              { mode: 0o600 },
            );
          }
          if (event === "different owner") {
            const journal = JSON.parse(NodeFS.readFileSync(marker, "utf8"));
            const root = NodePath.join(fixture.stateDir, ".secret-store-transition");
            const replacement = NodeCrypto.randomUUID();
            NodeFS.renameSync(
              NodePath.join(root, journal.operationId),
              NodePath.join(root, replacement),
            );
            NodeFS.writeFileSync(
              marker,
              JSON.stringify({ ...journal, operationId: replacement }) + "\n",
            );
          }
          if (event === "changed source")
            NodeFS.appendFileSync(NodePath.join(source, record), "new");
          throw new SkillTreeNative.SkillTreeNativeError({
            call: "fsync",
            reason: "io",
            code: "EPERM",
          });
        }
        strongSync(fd);
        if (stage === "abort-candidate-record:before-sync") candidateFlushes++;
      };
      n.unlink = (...args) => {
        if (event === "unlink refusal" && stage === "retirement-record:before-unlink") {
          interrupted = true;
          throw new SkillTreeNative.SkillTreeNativeError({
            call: "unlinkat",
            reason: "io",
            code: "EROFS",
          });
        }
        if (stage === "retirement-record:before-unlink") unlinks++;
        unlink(...args);
      };
      return library;
    });
    const boundary = {
      stop: "retirement:before-rename",
      "signal before unlink": "retirement-record:before-unlink",
      "signal after settlement": stableCut,
      "original before cursor": "retirement:before-rename",
      "original before unlink": "retirement-record:before-unlink",
      "control before unlink": "retirement-record:before-unlink",
      "control before park removal": "retirement-park:before-rmdir",
      "control before operation removal": "operation-retired:before-rmdir",
      "control before root removal": "transition-retired:before-rmdir",
      "original at settlement": stableCut,
    };
    const trace: string[] = [];
    const result = yield* run(
      fixture,
      direction,
      (step) => {
        stage = step;
        if (!blocked || !(event in boundary) || step !== boundary[event as keyof typeof boundary])
          return;
        injectedAt = step;
        unlinksAtCut = unlinks;
        if (event.startsWith("control")) NodeFS.appendFileSync(marker, " \n");
        if (step.endsWith(":before-rmdir")) {
          const root = NodePath.join(fixture.stateDir, ".secret-store-transition");
          const { operationId } = JSON.parse(NodeFS.readFileSync(marker, "utf8"));
          const op = NodePath.join(root, operationId);
          directoryAtCut = step.startsWith("retirement-park")
            ? NodePath.join(op, upgrade ? "v2.next" : "v1.next")
            : step.startsWith("operation-retired")
              ? op
              : root;
        }
        markerAtCut = NodeFS.readFileSync(marker);
        if (event === "stop") {
          interrupted = true;
          throw interruption;
        }
        if (event.startsWith("signal")) controller.abort(interruption);
        else if (!event.startsWith("control")) {
          const original = NodePath.join(source, record);
          NodeFS.chmodSync(original, 0o400);
          NodeFS.chmodSync(original, 0o600);
        }
      },
      trace,
      controller.signal,
    );
    expect(blocked).toBe(true);
    expect(result).toMatchObject({
      reason: "unreadable_image",
      outcome: event === "settled" ? "aborted" : "interrupted",
      detail: expect.stringContaining(direction + "-stage-record:before-sync fsync EPERM"),
    });
    expect(interrupted).toBe(event === "stop" || event === "unlink refusal");
    if (event in boundary) {
      expect(injectedAt).toBe(boundary[event as keyof typeof boundary]);
      expect(NodeFS.readFileSync(marker).equals(markerAtCut!)).toBe(true);
      expect(unlinks).toBe(unlinksAtCut);
      if (directoryAtCut) {
        expect(trace).not.toContain(injectedAt!.replace("before-rmdir", "after-rmdir"));
        expect(NodeFS.statSync(directoryAtCut, { throwIfNoEntry: false })?.isDirectory()).toBe(
          true,
        );
      } else if (injectedAt !== stableCut) expect(unlinks).toBe(0);
    }
    if (event.startsWith("signal") || event === "stop") {
      expect(trace.at(-1)).toBe(injectedAt);
      expect(opensAfterStop).toBe(0);
    }
    const detail = (result as Error & { detail: string }).detail;
    if (event === "unlink refusal")
      expect(detail).toContain("retirement-record:before-unlink unlinkat EROFS");
    if (event === "settled") {
      expect(candidateFlushes).toBe(1);
      expect(detail).toContain("Key retained.");
      if (!upgrade) expect(detail).toContain("Owned scratch sweep completed.");
      expect((yield* Effect.promise(() => statusSecretStore(fixture))).action).toBe(
        upgrade ? "legacy" : "v2",
      );
      expect(NodeFS.existsSync(NodePath.join(fixture.stateDir, ".secret-store-transition"))).toBe(
        false,
      );
    } else {
      expect(JSON.parse(NodeFS.readFileSync(marker, "utf8")).phase).toBe(
        injectedAt === stableCut ? stable : direction + "_prepare",
      );
    }
    if (event === "different owner")
      expect((yield* Effect.promise(() => statusSecretStore(fixture))).action).toBe(
        "abort-upgrade",
      );
    expect(NodeFS.existsSync(NodePath.join(source, record))).toBe(true);
    if (!upgrade) expect(NodeFS.existsSync(scratch)).toBe(false);
  }),
);

it.effect.each([
  ["upgrade_prepare", "before", "before"],
  ["prepare-candidate", "before", "aborted"],
  ["prepare-operation", "moved", "aborted"],
  ["prepare-candidate", "unreadable", "indeterminate"],
  ["upgrade_commit", "moved", "moved"],
] as const)(
  "uses the %s marker proof after %s EPERM for disposition %s",
  ([marker, cut, outcome]) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-prepare-move-", {
        createStateDir: true,
      });
      seed(fixture);
      const open = SkillTreeNative.openSkillTreeNative;
      let stage = "",
        injected = false,
        unreadable = false;
      using _open = vi
        .spyOn(SkillTreeNative, "openSkillTreeNative")
        .mockImplementation((...args) => {
          const library = open(...args);
          const n = library.native;
          const { rename, openRoot } = n;
          n.rename = (...args) => {
            if (injected || stage !== marker + ":before-rename") return rename(...args);
            injected = true;
            if (cut === "moved") rename(...args);
            unreadable = cut === "unreadable";
            throw new SkillTreeNative.SkillTreeNativeError({
              call: "renameat",
              code: "EPERM",
              reason: "io",
            });
          };
          n.openRoot = (...args) => {
            if (unreadable) {
              unreadable = false;
              throw new SkillTreeNative.SkillTreeNativeError({
                call: "openat",
                code: "EIO",
                reason: "io",
              });
            }
            return openRoot(...args);
          };
          return library;
        });
      const trace: string[] = [];
      const result = yield* run(
        fixture,
        "upgrade",
        (step) => {
          stage = step;
        },
        trace,
      );
      expect(injected).toBe(true);
      expect(result).toMatchObject({
        reason: "unreadable_image",
        outcome,
        detail: expect.stringContaining("renameat EPERM"),
      });
      expect(trace.includes("marker-temp:before-unlink")).toBe(
        outcome === "aborted" && cut === "before",
      );
      const fresh = yield* Effect.promise(() => statusSecretStore(fixture));
      if (outcome === "aborted") expect(fresh).toMatchObject({ phase: "legacy", action: "legacy" });
      else if (outcome === "moved") expect(fresh.phase).toBe("upgrade_commit");
      else expect(fresh.action).toBe("discard-marker-temp");
    }),
);

function observeStrongSync(trace: string[], names: ReadonlyArray<readonly [string, string]>) {
  const identities = new Map(
    names.map(([label, path]) => [NodeFS.statSync(path, { bigint: true }).ino, label]),
  );
  const open = SkillTreeNative.openSkillTreeNative;
  return vi.spyOn(SkillTreeNative, "openSkillTreeNative").mockImplementation((...args) => {
    const library = open(...args);
    const strongSync = library.native.strongSync;
    library.native.strongSync = (fd) => {
      strongSync(fd);
      const label = identities.get(library.native.stat(fd).ino);
      if (label) trace.push(`flushed:${label}`);
    };
    return library;
  });
}

it.effect.each(["upgrade", "downgrade"] as const)(
  "flushes the recovered key and every proved source before the first %s prepare marker",
  (direction) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-prepare-order-", {
        createStateDir: true,
      });
      seed(fixture);
      expect(yield* run(fixture, "upgrade", "key-temp:after-unlink")).toBe(interruption);
      const parent = NodePath.join(fixture.baseDir, "private-keys");
      const published = NodePath.join(parent, "server-secret-store-key.v1");
      const key = NodeFS.statSync(published, { bigint: true });
      expect(key.nlink).toBe(1n);
      expect(NodeFS.existsSync(NodePath.join(parent, ".server-secret-store-key.v1.next"))).toBe(
        false,
      );
      if (direction === "downgrade")
        expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
      const source = NodePath.join(
        fixture.stateDir,
        direction === "upgrade" ? "secrets" : "secrets-v2",
      );
      const trace: string[] = [];
      const [first, second] = [record, alternate].toSorted();
      using _observer = observeStrongSync(trace, [
        ["key", published],
        ["key-parent", parent],
        ["base", fixture.baseDir],
        ["first", NodePath.join(source, first!)],
        ["second", NodePath.join(source, second!)],
        ["source", source],
        ["state", fixture.stateDir],
      ]);
      const cut = `${direction}_prepare:before-rename`;
      expect(yield* run(fixture, direction, cut, trace)).toBe(interruption);
      expect(trace.filter((s) => s.startsWith("flushed:") || s === cut)).toEqual([
        "flushed:key",
        "flushed:key-parent",
        "flushed:base",
        "flushed:first",
        "flushed:second",
        "flushed:source",
        "flushed:state",
        cut,
      ]);
      expect(NodeFS.statSync(published, { bigint: true }).ino).toBe(key.ino);
    }),
);

it.effect.each(["normal", "unlink fails", "temp replaced"] as const)(
  "preserves a released V1 write when commit verification refuses (%s)",
  (cleanup) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-verify-marker-temp-", {
        createStateDir: true,
      });
      seed(fixture);
      const source = NodePath.join(fixture.stateDir, "secrets", record);
      const marker = NodePath.join(fixture.stateDir, "secret-store-layout.json");
      const next = marker + ".next";
      const renewed = NodeCrypto.randomBytes(23);
      let prepare: Buffer | undefined;
      let syncedCommit: Buffer | undefined;
      let replacementInode: bigint | undefined;
      let flushedAfterRemoval = false;
      let refusedUnlinks = 0;
      const state = NodeFS.statSync(fixture.stateDir, { bigint: true });
      const open = SkillTreeNative.openSkillTreeNative;
      using _native = vi
        .spyOn(SkillTreeNative, "openSkillTreeNative")
        .mockImplementation((...args) => {
          const bundle = open(...args);
          const native = bundle.native;
          const { strongSync, unlink } = native;
          native.strongSync = (fd) => {
            strongSync(fd);
            if (
              syncedCommit !== undefined &&
              native.stat(fd).ino === state.ino &&
              !NodeFS.existsSync(next)
            )
              flushedAfterRemoval = true;
          };
          native.unlink = (fd, name, kind) => {
            if (
              cleanup === "unlink fails" &&
              syncedCommit !== undefined &&
              name === NodePath.basename(next) &&
              native.stat(fd).ino === state.ino
            ) {
              refusedUnlinks++;
              throw new SkillTreeNative.SkillTreeNativeError({
                call: "unlink",
                code: "EIO",
                reason: "io",
              });
            }
            return unlink(fd, name, kind);
          };
          return bundle;
        });
      const result = yield* run(fixture, "upgrade", (step) => {
        if (step === "upgrade-stage-parent:after-sync") {
          prepare = NodeFS.readFileSync(marker);
          const temp = `${source}.${NodeCrypto.randomUUID()}.tmp`;
          NodeFS.writeFileSync(temp, renewed, { mode: 0o600 });
          NodeFS.chmodSync(temp, 0o600);
          NodeFS.renameSync(temp, source);
          NodeFS.chmodSync(source, 0o600);
        }
        if (step === "upgrade_commit-marker:after-sync") {
          syncedCommit = NodeFS.readFileSync(next);
          if (cleanup === "temp replaced") {
            NodeFS.renameSync(next, NodePath.join(fixture.fixtureRoot, "displaced"));
            NodeFS.writeFileSync(next, "foreign", { flag: "wx", mode: 0o600 });
            replacementInode = NodeFS.statSync(next, { bigint: true }).ino;
          }
        }
      });
      expect(result).toMatchObject({ reason: "manifest_mismatch" });
      expect(
        syncedCommit !== undefined &&
          prepare !== undefined &&
          NodeFS.readFileSync(marker).equals(prepare),
      ).toBe(true);
      expect(NodeFS.readFileSync(source).equals(renewed)).toBe(true);
      expect(refusedUnlinks).toBe(cleanup === "unlink fails" ? 1 : 0);
      if (cleanup === "normal") {
        expect(NodeFS.existsSync(next)).toBe(false);
        expect(flushedAfterRemoval).toBe(true);
        expect(yield* Effect.promise(() => statusSecretStore(fixture))).toMatchObject({
          phase: "upgrade_prepare",
          action: "abort-upgrade",
        });
        yield* fixtureCli(fixture).run("recover");
        expect(classifySecretStoreLayout(fixture.stateDir).status).toBe("legacy");
        expect(NodeFS.readFileSync(source).equals(renewed)).toBe(true);
      } else {
        expect(NodeFS.existsSync(next)).toBe(true);
        if (cleanup === "temp replaced") {
          expect(NodeFS.statSync(next, { bigint: true }).ino).toBe(replacementInode);
          expect(NodeFS.readFileSync(next).equals(Buffer.from("foreign"))).toBe(true);
        } else {
          expect(syncedCommit !== undefined && NodeFS.readFileSync(next).equals(syncedCommit)).toBe(
            true,
          );
        }
        expect((yield* Effect.promise(() => statusSecretStore(fixture))).action).toEqual({
          refuse: "unexpected_marker_temp",
        });
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect.each(["upgrade", "downgrade"] as const)(
  "flushes the actual %s abort cursor inputs on first recovery and re-entry",
  (direction) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-abort-cursor-order-", {
        createStateDir: true,
      });
      seed(fixture);
      const up = direction === "upgrade";
      if (!up) expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
      let stages = 0;
      expect(
        yield* run(fixture, direction, (edge) => {
          if (edge === `${direction}-stage-record:before-sync` && ++stages === 2)
            throw interruption;
        }),
      ).toBe(interruption);
      const marker = NodePath.join(fixture.stateDir, "secret-store-layout.json");
      const prepare = JSON.parse(NodeFS.readFileSync(marker, "utf8")) as {
        operationId: string;
        retirement?: unknown;
      };
      expect(prepare.retirement).toBeUndefined();
      const candidate = NodePath.join(
        fixture.stateDir,
        ".secret-store-transition",
        prepare.operationId,
        up ? "v2.next" : "v1.next",
      );
      const original = NodePath.join(fixture.stateDir, up ? "secrets" : "secrets-v2");
      const [first, second] = [record, alternate].toSorted();
      // A torn sealed staging write is still raw input to the abort cursor.
      if (up) NodeFS.truncateSync(NodePath.join(candidate, second!), 1);
      const trace: string[] = [];
      using _observer = observeStrongSync(trace, [
        ["staged-first", NodePath.join(candidate, first!)],
        ["staged-second", NodePath.join(candidate, second!)],
        ["candidate", candidate],
        ["original-first", NodePath.join(original, first!)],
        ["original-second", NodePath.join(original, second!)],
        ["original", original],
        ["state", fixture.stateDir],
      ]);
      let nextDigest: string | undefined;
      for (const removedFirst of [false, true]) {
        trace.length = 0;
        expect(yield* run(fixture, "recover", "retirement-marker-parent:after-sync", trace)).toBe(
          interruption,
        );
        const rename = trace.indexOf("retirement:before-rename");
        const before = trace.slice(0, rename);
        expect(before).toContain("flushed:original");
        expect(before).toContain("flushed:candidate");
        expect
          .soft(before.slice(0, before.lastIndexOf("flushed:original")))
          .toEqual(expect.arrayContaining(["flushed:original-first", "flushed:original-second"]));
        const staged = removedFirst
          ? ["flushed:staged-second"]
          : ["flushed:staged-first", "flushed:staged-second"];
        expect
          .soft(before.slice(0, before.lastIndexOf("flushed:candidate")))
          .toEqual(expect.arrayContaining(staged));
        expect(rename).toBeGreaterThan(0);
        expect(trace.slice(trace.indexOf("retirement:after-rename"), -1)).toContain(
          "flushed:state",
        );
        const { retirement } = JSON.parse(NodeFS.readFileSync(marker, "utf8")) as {
          retirement: { digest: string; nextDigest: string };
        };
        expect(retirement.nextDigest).toBeDefined();
        if (removedFirst) expect(retirement.digest === nextDigest).toBe(true);
        nextDigest = retirement.nextDigest;
        expect(NodeFS.existsSync(NodePath.join(candidate, first!))).toBe(!removedFirst);
        expect(NodeFS.existsSync(NodePath.join(candidate, second!))).toBe(true);
        if (!removedFirst)
          expect(yield* run(fixture, "recover", "retirement-record:after-unlink")).toBe(
            interruption,
          );
      }
      for (let replay = 0; replay < 2; replay++)
        expect(yield* run(fixture, "recover")).toMatchObject({ action: up ? "legacy" : "v2" });
    }),
);

it.effect.each(["upgrade", "downgrade"] as const)(
  "flushes the verified %s survivor before its retirement cursor even when recovery is interrupted",
  (direction) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-survivor-order-", {
        createStateDir: true,
      });
      seed(fixture);
      const up = direction === "upgrade";
      if (!up) expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
      expect(
        yield* run(
          fixture,
          direction,
          up ? "v2_cleanup:after-rename" : "legacy_cleanup:after-rename",
        ),
      ).toBe(interruption);
      const marker = NodePath.join(fixture.stateDir, "secret-store-layout.json");
      const prepared = NodeFS.readFileSync(marker);
      expect(yield* run(fixture, "recover", "retirement-survivor:after-sync")).toBe(interruption);
      expect(NodeFS.readFileSync(marker).equals(prepared)).toBe(true);
      const survivor = NodePath.join(fixture.stateDir, up ? "secrets-v2" : "secrets");
      const trace: string[] = [];
      using _observer = observeStrongSync(trace, [
        ["leaf", NodePath.join(survivor, record)],
        ["empty", NodePath.join(survivor, alternate)],
      ]);
      expect(yield* run(fixture, "recover", "retirement-record:after-unlink", trace)).toBe(
        interruption,
      );
      const cursor = trace.indexOf("retirement:before-rename");
      expect(cursor).toBeGreaterThan(0);
      expect(trace.slice(0, cursor)).toEqual(
        expect.arrayContaining(["flushed:leaf", "flushed:empty"]),
      );
      const durableCursor = trace.indexOf("retirement-marker-parent:after-sync");
      expect(durableCursor).toBeGreaterThan(cursor);
      expect(durableCursor).toBeLessThan(trace.indexOf("retirement-record:before-unlink"));
      expect(yield* run(fixture, "recover")).toMatchObject({ action: up ? "v2" : "legacy" });
    }),
);

it.effect.each([
  ["cleanup", "retirement:before-rename", 1, "released replacement"],
  ["cleanup", "retirement:before-rename", 1, "identical later member"],
  ["cleanup", "retirement-record:before-unlink", 1, "in-place rewrite"],
  ["cleanup", "retirement-record:before-unlink", 2, "released replacement"],
  ["cleanup", "retirement:before-rename", 1, "new member of an empty store"],
  ["abort", "retirement:before-rename", 1, "released replacement"],
] as const)(
  "preserves the retiree in %s at %s #%i after a %s",
  ([phase, cut, occurrence, change]) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-retirement-interleave-", {
        createStateDir: true,
      });
      const legacy = NodePath.join(fixture.stateDir, "secrets");
      NodeFS.mkdirSync(legacy, 0o700);
      const names = [record, alternate].toSorted();
      const empty = change === "new member of an empty store";
      if (!empty) {
        for (const name of names) {
          const path = NodePath.join(legacy, name);
          NodeFS.writeFileSync(path, "first", { mode: 0o600 });
          NodeFS.utimesSync(path, mtime, mtime);
        }
      }
      if (phase === "cleanup") {
        expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
        expect(yield* run(fixture, "downgrade", "legacy_cleanup:after-rename")).toBe(interruption);
      } else {
        expect(yield* run(fixture, "upgrade", "upgrade-stage-record:before-sync")).toBe(
          interruption,
        );
      }
      const marker = NodePath.join(fixture.stateDir, "secret-store-layout.json");
      const prior = NodeFS.readFileSync(marker);
      const journal = JSON.parse(prior.toString("utf8")) as {
        cleanupOperationId?: string;
        operationId?: string;
      };
      const park = NodePath.join(
        fixture.stateDir,
        ".secret-store-transition",
        (journal.cleanupOperationId ?? journal.operationId)!,
        phase === "cleanup" ? "v2.previous" : "v2.next",
      );
      const parked = NodeFS.statSync(park, { bigint: true });
      const leaf = NodePath.join(park, names[occurrence - 1]!);
      const sealed = empty ? undefined : NodeFS.readFileSync(leaf);
      const live = NodePath.join(
        legacy,
        names[change === "identical later member" ? 1 : occurrence - 1]!,
      );
      const trace: string[] = [];
      let visits = 0;
      const result = yield* run(
        fixture,
        "recover",
        (edge) => {
          if (edge !== cut || ++visits !== occurrence) return;
          if (change === "in-place rewrite") {
            NodeFS.writeFileSync(live, "later");
            NodeFS.utimesSync(live, mtime, mtime);
            return;
          }
          const temp = live + ".cb49ad0a-3255-4db4-b855-a9552ca93b09.tmp";
          NodeFS.writeFileSync(temp, change === "identical later member" ? "first" : "later", {
            flag: "wx",
            mode: 0o600,
          });
          NodeFS.chmodSync(temp, 0o600);
          if (change === "identical later member") NodeFS.utimesSync(temp, mtime, mtime);
          NodeFS.renameSync(temp, live);
          NodeFS.chmodSync(live, 0o600);
        },
        trace,
      );
      expect(visits).toBeGreaterThanOrEqual(occurrence);
      expect
        .soft(result)
        .toMatchObject({ reason: expect.stringMatching(/^(identity|manifest)_mismatch$/) });
      expect
        .soft(trace.filter((edge) => edge === "retirement-record:after-unlink"))
        .toHaveLength(occurrence - 1);
      expect
        .soft(NodeFS.statSync(park, { bigint: true, throwIfNoEntry: false })?.ino)
        .toBe(parked.ino);
      if (sealed)
        expect.soft(NodeFS.existsSync(leaf) && NodeFS.readFileSync(leaf).equals(sealed)).toBe(true);
      const after = NodeFS.readFileSync(marker);
      if (cut === "retirement:before-rename") expect.soft(after.equals(prior)).toBe(true);
      else expect(JSON.parse(after.toString("utf8"))).toHaveProperty("retirement.digest");
    }),
);

it.effect.each(["record-temp:after-unlink", "record-temp-parent:after-sync"])(
  "retries a sealed scratch sweep interrupted at %s before publishing prepare",
  (cut) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-record-sweep-", {
        createStateDir: true,
      });
      seed(fixture);
      expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
      const directory = NodePath.join(fixture.stateDir, "secrets-v2");
      const scratch = NodePath.join(directory, ".record.11111111-2222-4333-8444-555555555555.tmp");
      NodeFS.writeFileSync(scratch, "", { mode: 0o600 });
      const trace: string[] = [];
      using _observer = observeStrongSync(trace, [["source", directory]]);
      expect(yield* run(fixture, "downgrade", cut, trace)).toBe(interruption);
      expect(NodeFS.existsSync(scratch)).toBe(false);
      expect(trace.includes("flushed:source")).toBe(cut === "record-temp-parent:after-sync");
      trace.length = 0;
      expect(yield* run(fixture, "downgrade", "downgrade_prepare:before-rename", trace)).toBe(
        interruption,
      );
      expect(trace).toContain("flushed:source");
      expect(trace).not.toContain("record-temp:before-unlink");
      expect(yield* run(fixture, "recover")).toMatchObject({ action: "v2" });
    }),
);

it.effect("only the conversion owner strongly flushes the legacy scratch directory", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-legacy-sweep-", { createStateDir: true });
    seed(fixture);
    const source = NodePath.join(fixture.stateDir, "secrets");
    const scratch = NodePath.join(source, record + ".123e4567-e89b-42d3-a456-426614174000.tmp");
    const lease = acquireLayoutLocks(fixture.stateDir, [], {
      mode: "exclusive",
      busyTimeoutMs: 0,
      createIfMissing: true,
    });
    try {
      const trace: string[] = [];
      using _observer = observeStrongSync(trace, [["source", source]]);
      for (const owner of ["other-maintenance", "secrets-store-upgrade"]) {
        NodeFS.writeFileSync(scratch, "", { mode: 0o600 });
        const cleaned = yield* cleanLegacySecretsDirectory({
          stateDir: fixture.stateDir,
          secretsDir: source,
          layoutLease: lease,
          owner,
          fault: (event) => trace.push(event),
        });
        expect(cleaned.status).toBe("ready");
        expect(NodeFS.existsSync(scratch)).toBe(false);
        const barriers = trace.slice(
          trace.indexOf("legacy-artifact-parent:before-sync") + 1,
          trace.indexOf("legacy-artifact-parent:after-sync"),
        );
        expect(barriers).toEqual(owner === "secrets-store-upgrade" ? ["flushed:source"] : []);
        trace.length = 0;
      }
    } finally {
      lease.release();
    }
  }),
);

it.effect.each(["prepare", "cleanup"] as const)(
  "keeps the controlling marker when a verified leaf changes during its %s flush",
  (phase) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-flush-proof-", {
        createStateDir: true,
      });
      seed(fixture);
      const preparing = phase === "prepare";
      if (!preparing)
        expect(yield* run(fixture, "upgrade", "v2_cleanup:after-rename")).toBe(interruption);
      const marker = NodePath.join(fixture.stateDir, "secret-store-layout.json");
      const previous = preparing ? undefined : NodeFS.readFileSync(marker);
      const source = NodePath.join(fixture.stateDir, preparing ? "secrets" : "secrets-v2");
      const first = [record, alternate].toSorted()[0]!;
      const afterFlush = preparing
        ? "prepare-original-record:after-sync"
        : "retirement-survivor:after-sync";
      const result = yield* run(fixture, preparing ? "upgrade" : "recover", (edge) => {
        if (edge === afterFlush) NodeFS.appendFileSync(NodePath.join(source, first), "changed");
      });
      expect(result).toMatchObject({ reason: "identity_mismatch" });
      if (previous) expect(NodeFS.readFileSync(marker).equals(previous)).toBe(true);
      else expect(NodeFS.existsSync(marker)).toBe(false);
    }),
);

it.effect.each([
  ["upgrade", "before", "exchange-upgrade"],
  ["upgrade", "after", "park-source"],
  ["downgrade", "before", "exchange-downgrade"],
  ["downgrade", "after", "park-v2"],
] as const)("keeps both names at the %s exchange %s the syscall", ([direction, side, action]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-exchange-cut-", { createStateDir: true });
    const value = seed(fixture);
    const upgrade = direction === "upgrade";
    if (!upgrade) expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
    const live = NodePath.join(fixture.stateDir, "secrets");
    const original = NodeFS.lstatSync(live, { bigint: true }).ino;
    const open = SkillTreeNative.openSkillTreeNative;
    let calls = 0;
    using _open = vi.spyOn(SkillTreeNative, "openSkillTreeNative").mockImplementation((...args) => {
      const library = open(...args);
      const n = library.native;
      const rename = n.rename;
      n.rename = (from, source, to, target, mode) => {
        if (source !== "secrets" && target !== "secrets")
          return rename(from, source, to, target, mode);
        expect([source, target, mode]).toEqual(["v2.fence", "secrets", "exchange"]);
        const staged = n.statAt(from, source)!.ino;
        expect(n.statAt(to, target)!.ino).toBe(original);
        rename(from, source, to, target, mode);
        expect(n.statAt(from, source)!.ino).toBe(original);
        expect(n.statAt(to, target)!.ino).toBe(staged);
        calls++;
      };
      return library;
    });
    const cut = `exchange-${direction}:${side}-rename`;
    expect(yield* run(fixture, direction, cut)).toBe(interruption);
    const before = side === "before";
    expect(calls).toBe(before ? 0 : 1);
    const marker = NodePath.join(fixture.stateDir, "secret-store-layout.json");
    const journal = JSON.parse(NodeFS.readFileSync(marker, "utf8"));
    expect(journal.phase).toBe(direction + "_commit");
    const stage = NodePath.join(
      fixture.stateDir,
      ".secret-store-transition",
      journal.operationId,
      "v2.fence",
    );
    expect(NodeFS.lstatSync(before ? live : stage, { bigint: true }).ino).toBe(original);
    const liveIsClear = upgrade === before;
    const clear = liveIsClear ? live : stage;
    const fence = liveIsClear ? stage : live;
    expect(NodeFS.readFileSync(NodePath.join(clear, record)).equals(value)).toBe(true);
    expect(NodeFS.readFileSync(fence, "utf8")).toBe("t3-secret-store-v2\n");
    expect((yield* Effect.promise(() => statusSecretStore(fixture))).action).toBe(action);
    expect(yield* run(fixture, "recover")).toMatchObject({ action: upgrade ? "v2" : "legacy" });
    expect(calls).toBe(1);
    expect(NodeFS.existsSync(NodePath.join(fixture.stateDir, ".secret-store-transition"))).toBe(
      false,
    );
  }),
);

it.effect.each([
  ["upgrade", "EINVAL", "legacy"],
  ["upgrade", "EOPNOTSUPP", "legacy"],
  ["downgrade", "EINVAL", "v2"],
  ["downgrade", "EOPNOTSUPP", "v2"],
] as const)("refuses %s before prepare if exchange returns %s", ([command, code, phase]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-exchange-admission-", {
      createStateDir: true,
    });
    seed(fixture);
    if (command === "downgrade")
      expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
    yield* SecretStoreAdmission.acquireLayoutAdmission({
      ...fixture,
      mode: "exclusive",
      busyTimeoutMs: 0,
      createIfMissing: true,
      purpose: "maintenance",
    }).pipe(Effect.scoped);
    const before = NodeFS.readdirSync(fixture.baseDir, { recursive: true }).sort();
    const open = SkillTreeNative.openSkillTreeNative;
    using _open = vi.spyOn(SkillTreeNative, "openSkillTreeNative").mockImplementation((...args) => {
      const library = open(...args);
      const rename = library.native.rename;
      library.native.rename = (...args) => {
        if (args[4] === "exchange")
          throw new SkillTreeNative.SkillTreeNativeError({ call: "renameat2", code, reason: "io" });
        rename(...args);
      };
      return library;
    });
    using _profile = admitFixtureConversion(fixture.baseDir);
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const lease = yield* SecretStoreAdmission.acquireLayoutAdmission({
          ...fixture,
          mode: "exclusive",
          busyTimeoutMs: 0,
          createIfMissing: false,
          purpose: "maintenance",
        });
        return yield* Effect.result(
          Migration.runAdmittedSecretStoreTransition({ ...fixture, command, lease }),
        );
      }),
    );
    expect
      .soft(result)
      .toMatchObject({ _tag: "Failure", failure: { reason: "unsupported_filesystem" } });
    expect.soft(NodeFS.readdirSync(fixture.baseDir, { recursive: true }).sort()).toEqual(before);
    expect((yield* Effect.promise(() => statusSecretStore(fixture))).action).toBe(phase);
  }),
);

const upgradeCuts = [
  ["U1", "key-file:after-create", "legacy"],
  ["U1", "key-file:after-partial-write", "legacy"],
  ["U1", "key-file:before-sync", "legacy"],
  ["U1", "key-publish:after-link", "legacy"],
  ["U2", "upgrade_prepare-marker:after-create", "legacy"],
  ["U2", "upgrade_prepare-marker:after-partial-write", "legacy"],
  ["U2", "upgrade_prepare:before-rename", "legacy"],
  ["U2", "upgrade_prepare:after-rename", "legacy"],
  ["U2", "operation-directory:after-sync", "legacy"],
  ["U2", "upgrade-stage-record:before-sync", "legacy"],
  ["U3 old marker", "upgrade_commit:before-rename", "legacy"],
  ["U3 old marker", "upgrade_commit-marker:after-partial-write", "legacy"],
  ["U3 new marker", "upgrade_commit:after-rename", "v2"],
  ["U4", "publish-v2:after-rename", "v2"],
  ["UC5 destination", "exchange-upgrade-destination:after-sync", "v2"],
  ["UC5 source", "exchange-upgrade-source:after-sync", "v2"],
  ["UC6", "park-source:after-rename", "v2"],
  ["P9W", "upgrade-fence:before-sync", "legacy"],
  ["P9W", "upgrade-fence:after-create", "legacy"],
  ["P9W", "upgrade-fence:after-partial-write", "legacy"],
  ["U7 old marker", "v2_cleanup:before-rename", "v2"],
  ["U7 new marker", "v2_cleanup:after-rename", "v2"],
  ["U7 during retirement", "retirement-record:after-unlink", "v2"],
  ["U8", "operation-retired:after-sync", "v2"],
  ["U8 cleanup marker", "v2:before-rename", "v2"],
] as const;

it.effect.each(upgradeCuts)("recovers %s at %s", ([_row, cut, expected]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-convert-cut-", { createStateDir: true });
    const value = seed(fixture);
    expect(yield* run(fixture, "upgrade", cut)).toBe(interruption);
    expect(yield* run(fixture, "recover")).toMatchObject({ action: expected });
    expect(yield* run(fixture, "recover")).toMatchObject({ action: expected });
    if (expected === "legacy") {
      expect(
        NodeFS.readFileSync(NodePath.join(fixture.stateDir, "secrets", record)).equals(value),
      ).toBe(true);
      expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
    }
    const sealed = NodePath.join(fixture.stateDir, "secrets-v2", record);
    expect(NodeFS.statSync(sealed).mtimeMs).toBe(mtime * 1000);
    expect(NodeFS.readFileSync(sealed).equals(value)).toBe(false);
    expect(NodeFS.readFileSync(NodePath.join(fixture.stateDir, "secrets"), "utf8")).toBe(
      "t3-secret-store-v2\n",
    );
    expect(NodeFS.existsSync(NodePath.join(fixture.stateDir, ".secret-store-transition"))).toBe(
      false,
    );
  }),
);

const downgradeCuts = [
  ["Down 1", "downgrade_prepare-marker:after-create", "v2"],
  ["Down 1", "downgrade_prepare-marker:after-partial-write", "v2"],
  ["Down 1", "downgrade_prepare:after-rename", "v2"],
  ["Down 1 staged", "downgrade-stage-record:before-sync", "v2"],
  ["Down 2 old marker", "downgrade_commit:before-rename", "v2"],
  ["Down 2 new marker", "downgrade_commit:after-rename", "legacy"],
  ["DC2", "stage-clear:after-rename", "legacy"],
  ["DC3 destination", "exchange-downgrade-destination:after-sync", "legacy"],
  ["DC3 source", "exchange-downgrade-source:after-sync", "legacy"],
  ["Down 5", "park-v2:after-rename", "legacy"],
  ["Down 6", "legacy_cleanup:after-rename", "legacy"],
  ["Down 6 during retirement", "retirement-record:after-unlink", "legacy"],
  ["Down 6 cleanup marker", "legacy:before-rename", "legacy"],
] as const;

it.effect.each(downgradeCuts)("recovers %s at %s", ([_row, cut, expected]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-downgrade-cut-", {
      createStateDir: true,
    });
    const value = seed(fixture);
    expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
    expect(yield* run(fixture, "downgrade", cut)).toBe(interruption);
    expect(yield* run(fixture, "recover")).toMatchObject({ action: expected });
    expect(yield* run(fixture, "recover")).toMatchObject({ action: expected });
    if (expected === "v2") {
      expect(yield* run(fixture, "downgrade")).toMatchObject({ action: "legacy" });
    }
    const legacy = NodePath.join(fixture.stateDir, "secrets");
    expect(NodeFS.readFileSync(NodePath.join(legacy, record)).equals(value)).toBe(true);
    expect(NodeFS.statSync(NodePath.join(legacy, record)).mtimeMs).toBe(mtime * 1000);
    expect(NodeFS.statSync(NodePath.join(legacy, alternate)).size).toBe(0);
    expect(NodeFS.existsSync(NodePath.join(fixture.stateDir, "secrets-v2"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(fixture.stateDir, ".secret-store-transition"))).toBe(
      false,
    );
  }),
);

it.effect.each(["empty", "prefix", "complete", "foreign"] as const)(
  "checks %s ordinary sealed scratch before startup and still reads the committed record",
  (kind) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-record-cut-", { createStateDir: true });
      const value = seed(fixture);
      expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
      const directory = NodePath.join(fixture.stateDir, "secrets-v2");
      const sealed = NodeFS.readFileSync(NodePath.join(directory, record));
      const scratch = NodePath.join(directory, ".record.11111111-2222-4333-8444-555555555555.tmp");
      const bytes =
        kind === "foreign"
          ? Buffer.from("T3SR\x02foreign")
          : sealed.subarray(0, kind === "empty" ? 0 : kind === "prefix" ? 12 : sealed.length);
      NodeFS.writeFileSync(scratch, bytes, { mode: 0o600 });
      const status = yield* Effect.promise(() => statusSecretStore(fixture));
      const startup = Effect.gen(function* () {
        yield* holdServerOwnershipLock(NodePath.join(fixture.stateDir, "server-runtime.json"));
        const lease = yield* SecretStoreAdmission.acquireLayoutAdmission({
          ...fixture,
          mode: "shared",
          busyTimeoutMs: 0,
        });
        yield* verifyAdmittedSecretStoreAtStartup(fixture, lease);
        const config = yield* makeIsolatedServerConfig(fixture);
        const store = yield* ServerSecretStore.make.pipe(
          Effect.provideService(ServerConfig.ServerConfig, config),
          Effect.provideService(SecretStoreAdmission.SecretStoreLayoutLease, lease),
        );
        return yield* store.get(record.slice(0, -4));
      }).pipe(Effect.scoped);
      if (kind === "foreign") {
        expect(status).toMatchObject({ action: { refuse: "unexpected_artifact" } });
        expect(yield* Effect.flip(startup)).toMatchObject({ reason: "unexpected_artifact" });
        expect(NodeFS.readFileSync(scratch).equals(bytes)).toBe(true);
      } else {
        expect(status).toMatchObject({ action: "v2", recordTemp: "owned" });
        expect(Buffer.from(Option.getOrThrow(yield* startup)).equals(value)).toBe(true);
        expect(NodeFS.existsSync(scratch)).toBe(false);
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect.each(["after-create", "after-partial-write"] as const)(
  "owned startup removes an unpublished first journal at %s and admits the original store",
  (cut) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-initial-marker-cut-", {
        createStateDir: true,
      });
      const value = seed(fixture);
      expect(yield* run(fixture, "upgrade", `upgrade_prepare-marker:${cut}`)).toBe(interruption);
      yield* holdServerOwnershipLock(NodePath.join(fixture.stateDir, "server-runtime.json"));
      yield* finishOwnedSecretStoreCleanup(fixture);
      const config = yield* makeIsolatedServerConfig(fixture);
      const store = yield* ServerSecretStore.make.pipe(
        Effect.provideService(ServerConfig.ServerConfig, config),
      );
      expect(
        Buffer.from(Option.getOrThrow(yield* store.get(record.slice(0, -4)))).equals(value),
      ).toBe(true);
      expect(
        NodeFS.existsSync(NodePath.join(fixture.stateDir, "secret-store-layout.json.next")),
      ).toBe(false);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect.each([
  ["publish-v2", "upgrade", "upgrade_commit:after-rename"],
  ["exchange-upgrade", "upgrade", "publish-v2:after-rename"],
  ["park-source", "upgrade", "exchange-upgrade:after-rename"],
  ["abort-upgrade", "upgrade", "upgrade-fence:after-create"],
  ["stage-clear", "downgrade", "downgrade_commit:after-rename"],
  ["exchange-downgrade", "downgrade", "stage-clear:after-rename"],
  ["park-v2", "downgrade", "exchange-downgrade:after-rename"],
  ["remove-parked-fence", "downgrade", "retirement-park:after-rmdir"],
] as const)(
  "preserves an empty marker temp when the next action is %s",
  ([action, direction, boundary]) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-foreign-empty-marker-", {
        createStateDir: true,
      });
      seed(fixture);
      if (direction === "downgrade")
        expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
      expect(yield* run(fixture, direction, boundary)).toBe(interruption);
      expect((yield* Effect.promise(() => statusSecretStore(fixture))).action).toBe(action);
      const next = NodePath.join(fixture.stateDir, "secret-store-layout.json.next");
      NodeFS.writeFileSync(next, "", { flag: "wx", mode: 0o600 });
      expect
        .soft((yield* Effect.promise(() => statusSecretStore(fixture))).action)
        .toEqual({ refuse: "unexpected_marker_temp" });
      const admission = yield* SecretStoreAdmission.checkStableLayoutReadOnly(
        fixture.baseDir,
        fixture.stateDir,
      ).pipe(Effect.result);
      expect
        .soft(admission._tag === "Failure" && admission.failure.reason)
        .toBe("unexpected_marker_temp");
      expect
        .soft(yield* run(fixture, "recover"))
        .toMatchObject({ reason: "unexpected_marker_temp" });
      expect(NodeFS.existsSync(next)).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  ["empty", ""],
  [
    "partial",
    '{"version":1,"phase":"upgrade_prepare","operationId":"11111111-2222-4333-8444-555555555555","keyId":"',
  ],
] as const)("preserves a %s first-prepare temp when the host key is absent", ([_kind, bytes]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-keyless-marker-", {
      createStateDir: true,
    });
    seed(fixture);
    const next = NodePath.join(fixture.stateDir, "secret-store-layout.json.next");
    NodeFS.writeFileSync(next, bytes, { mode: 0o600 });
    expect
      .soft((yield* Effect.promise(() => statusSecretStore(fixture))).action)
      .toEqual({ refuse: "unexpected_marker_temp" });
    const admission = yield* SecretStoreAdmission.checkStableLayoutReadOnly(
      fixture.baseDir,
      fixture.stateDir,
    ).pipe(Effect.result);
    expect
      .soft(admission._tag === "Failure" && admission.failure.reason)
      .toBe("unexpected_marker_temp");
    expect.soft(yield* run(fixture, "recover")).toMatchObject({ reason: "unexpected_marker_temp" });
    expect(NodeFS.existsSync(next)).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  ["corrupt live record", "record_corrupt"],
  ["missing key", "key_missing"],
  ["changed retirement remainder", "manifest_mismatch"],
] as const)("keeps the original refusal with a marker temp and %s", ([fault, reason]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-marker-refusal-", {
      createStateDir: true,
    });
    seed(fixture);
    if (fault === "changed retirement remainder") {
      expect(yield* run(fixture, "upgrade", "retirement-marker:after-partial-write")).toBe(
        interruption,
      );
      const root = NodePath.join(fixture.stateDir, ".secret-store-transition");
      const parked = NodePath.join(root, NodeFS.readdirSync(root)[0]!, "v1.previous", record);
      NodeFS.writeFileSync(parked, "changed");
    } else {
      expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
      expect(yield* run(fixture, "downgrade", "downgrade_prepare-marker:after-partial-write")).toBe(
        interruption,
      );
      if (fault === "missing key") {
        NodeFS.unlinkSync(
          NodePath.join(fixture.baseDir, "private-keys", "server-secret-store-key.v1"),
        );
      } else {
        NodeFS.writeFileSync(NodePath.join(fixture.stateDir, "secrets-v2", record), "changed");
      }
    }
    const next = NodePath.join(fixture.stateDir, "secret-store-layout.json.next");
    expect((yield* Effect.promise(() => statusSecretStore(fixture))).action).toEqual({
      refuse: reason,
    });
    expect(yield* run(fixture, "recover")).toMatchObject({ reason });
    expect(NodeFS.existsSync(next)).toBe(true);
  }),
);

it.effect.each([
  ["upgrade", "transition-retired:before-rmdir", "unexpected_marker_temp"],
  ["downgrade", "transition-retired:before-rmdir", "unexpected_marker_temp"],
  ["upgrade", "retirement-park:before-rmdir", "unexpected_marker_temp"],
  ["downgrade", "retirement-park:before-rmdir", "unexpected_marker_temp"],
  ["upgrade", "transition-retired:after-rmdir", "discard-marker-temp"],
  ["downgrade", "transition-retired:after-rmdir", "discard-marker-temp"],
] as const)("empty marker authorship in %s at %s", ([direction, cut, expected]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-empty-retirement-marker-", {
      createStateDir: true,
    });
    seed(fixture);
    if (direction === "downgrade")
      expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
    expect(yield* run(fixture, direction, cut)).toBe(interruption);
    const next = NodePath.join(fixture.stateDir, "secret-store-layout.json.next");
    NodeFS.writeFileSync(next, "", { mode: 0o600 });
    const status = yield* Effect.promise(() => statusSecretStore(fixture));
    if (expected === "discard-marker-temp") {
      expect(status.action).toBe(expected);
      expect(yield* run(fixture, "recover")).toMatchObject({
        action: direction === "upgrade" ? "v2" : "legacy",
      });
      expect(NodeFS.existsSync(next)).toBe(false);
    } else {
      expect(status.action).toEqual({ refuse: expected });
      expect(yield* run(fixture, "recover")).toMatchObject({ reason: expected });
      expect(NodeFS.existsSync(next)).toBe(true);
    }
  }),
);

it.effect.each([
  ["wide sealed record", "v2"],
  ["sealed record directory", "v2"],
  ["foreign name during upgrade cleanup", "v2_cleanup"],
  ["writer scratch during upgrade cleanup", "v2_cleanup"],
  ["foreign name during downgrade prepare", "downgrade_prepare"],
] as const)("reports a sealed member as an unexpected artifact for %s", ([member, phase]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-invalid-sealed-member-", {
      createStateDir: true,
    });
    seed(fixture);
    if (phase === "v2_cleanup") {
      expect(yield* run(fixture, "upgrade", "v2_cleanup:after-rename")).toBe(interruption);
    } else {
      expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
      if (phase === "downgrade_prepare") {
        expect(yield* run(fixture, "downgrade", "downgrade_prepare:after-rename")).toBe(
          interruption,
        );
      }
    }
    const sealed = NodePath.join(fixture.stateDir, "secrets-v2");
    switch (member) {
      case "wide sealed record":
        NodeFS.chmodSync(NodePath.join(sealed, record), 0o644);
        break;
      case "sealed record directory":
        NodeFS.mkdirSync(NodePath.join(sealed, "stray.bin"));
        break;
      case "writer scratch during upgrade cleanup":
        NodeFS.writeFileSync(
          NodePath.join(sealed, ".record.11111111-2222-4333-8444-555555555555.tmp"),
          "",
          { mode: 0o600 },
        );
        break;
      default:
        NodeFS.writeFileSync(NodePath.join(sealed, "stray.txt"), "fixture", { mode: 0o600 });
    }
    const reason = "unexpected_artifact";
    const layout = phase === "downgrade_prepare" ? "layout_recovery" : phase;
    expect.soft(classifySecretStoreLayout(fixture.stateDir)).toMatchObject({ status: layout });
    expect(yield* Effect.promise(() => statusSecretStore(fixture))).toMatchObject({
      phase,
      action: { refuse: reason },
    });
    expect(yield* run(fixture, "recover")).toMatchObject({ reason });
  }),
);

it.effect("one recover discards both owned marker and record scratch on a sealed home", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-recover-two-temps-", {
      createStateDir: true,
    });
    seed(fixture);
    expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
    expect(yield* run(fixture, "downgrade", "downgrade_prepare-marker:after-partial-write")).toBe(
      interruption,
    );
    const next = NodePath.join(fixture.stateDir, "secret-store-layout.json.next");
    const scratch = NodePath.join(
      fixture.stateDir,
      "secrets-v2",
      ".record.11111111-2222-4333-8444-555555555555.tmp",
    );
    NodeFS.writeFileSync(scratch, "", { mode: 0o600 });
    expect(yield* Effect.promise(() => statusSecretStore(fixture))).toMatchObject({
      action: "discard-marker-temp",
      recordTemp: "owned",
    });
    yield* fixtureCli(fixture).run("recover");
    expect(NodeFS.existsSync(next)).toBe(false);
    expect(NodeFS.existsSync(scratch)).toBe(false);
    expect(yield* Effect.promise(() => statusSecretStore(fixture))).toMatchObject({ action: "v2" });
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
);

it.effect.each([
  ["remove-key", "key_missing"],
  ["corrupt-target", "record_corrupt"],
  ["remove-target-record", "manifest_mismatch"],
  ["change-target-mtime", "manifest_mismatch"],
  ["competing-directory", "conflicting_paths"],
  ["replace-park", "identity_mismatch"],
  ["remove-park-before-retirement", "missing_image"],
])("keeps the original and the published marker when %s", ([damage, reason]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-convert-conflict-", {
      createStateDir: true,
    });
    seed(fixture);
    const cut =
      damage === "competing-directory" ? "park-source:after-rename" : "v2_cleanup:after-rename";
    expect(yield* run(fixture, "upgrade", cut)).toBe(interruption);
    const markerPath = NodePath.join(fixture.stateDir, "secret-store-layout.json");
    const marker = NodeFS.readFileSync(markerPath, "utf8");
    const journal = JSON.parse(marker) as { operationId?: string; cleanupOperationId?: string };
    const operation = NodePath.join(
      fixture.stateDir,
      ".secret-store-transition",
      journal.operationId ?? journal.cleanupOperationId!,
    );
    const park = NodePath.join(operation, "v1.previous");
    const live = NodePath.join(fixture.stateDir, "secrets-v2", record);
    if (damage === "remove-key")
      NodeFS.unlinkSync(
        NodePath.join(fixture.baseDir, "private-keys", "server-secret-store-key.v1"),
      );
    if (damage === "corrupt-target") NodeFS.writeFileSync(live, Buffer.alloc(60));
    if (damage === "remove-target-record") NodeFS.unlinkSync(live);
    if (damage === "change-target-mtime") NodeFS.utimesSync(live, mtime + 60, mtime + 60);
    if (damage === "competing-directory") {
      const live = NodePath.join(fixture.stateDir, "secrets");
      NodeFS.renameSync(live, NodePath.join(fixture.stateDir, "competing-fence"));
      NodeFS.mkdirSync(live, { mode: 0o700 });
    }
    if (damage === "replace-park") {
      NodeFS.renameSync(park, NodePath.join(fixture.stateDir, "other-park"));
      NodeFS.mkdirSync(park, { mode: 0o700 });
    }
    if (damage === "remove-park-before-retirement") {
      NodeFS.unlinkSync(NodePath.join(park, record));
      NodeFS.unlinkSync(NodePath.join(park, alternate));
      NodeFS.rmdirSync(park);
    }
    expect(yield* Effect.promise(() => statusSecretStore(fixture))).toMatchObject({
      action: { refuse: reason },
    });
    expect(yield* run(fixture, "recover")).toMatchObject({ reason });
    expect(NodeFS.existsSync(park)).toBe(damage !== "remove-park-before-retirement");
    expect(NodeFS.existsSync(live)).toBe(damage !== "remove-target-record");
    expect(NodeFS.readFileSync(markerPath, "utf8") === marker).toBe(true);
  }),
);

it.effect("status uses no lock and empty conversion creates an authenticated empty V2 layout", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-convert-empty-", {
      createStateDir: true,
    });
    expect(yield* Effect.promise(() => statusSecretStore(fixture))).toMatchObject({
      action: "legacy",
    });
    expect(NodeFS.readdirSync(fixture.stateDir)).toEqual([]);
    expect(yield* run(fixture, "upgrade")).toMatchObject({ reason: "legacy_store_uninitialized" });
    NodeFS.mkdirSync(NodePath.join(fixture.stateDir, "secrets"), 0o700);
    expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
    expect(NodeFS.readdirSync(NodePath.join(fixture.stateDir, "secrets-v2"))).toEqual([]);
    expect(yield* run(fixture, "downgrade")).toMatchObject({ action: "legacy" });
    expect(NodeFS.readdirSync(NodePath.join(fixture.stateDir, "secrets"))).toEqual([]);
  }),
);

it.effect.each(["upgrade", "downgrade", "corrupt"] as const)(
  "requires owned startup admission for %s cleanup",
  (direction) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-convert-startup-", {
        createStateDir: true,
      });
      seed(fixture);
      if (direction === "downgrade") {
        expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
        expect(yield* run(fixture, "downgrade", "legacy_cleanup:after-rename")).toBe(interruption);
      } else {
        expect(yield* run(fixture, "upgrade", "v2_cleanup:after-rename")).toBe(interruption);
      }
      const shared = SecretStoreAdmission.acquireLayoutAdmission({
        ...fixture,
        mode: "shared",
        busyTimeoutMs: 0,
      });
      const blocked = yield* Effect.scoped(Effect.flip(shared));
      expect(blocked.reason).toBe("layout_recovery");
      yield* holdServerOwnershipLock(NodePath.join(fixture.stateDir, "server-runtime.json"));
      if (direction === "corrupt") {
        NodeFS.writeFileSync(NodePath.join(fixture.stateDir, "secrets-v2", record), "invalid");
        const error = yield* Effect.flip(finishOwnedSecretStoreCleanup(fixture));
        expect(error.reason).toBe("record_corrupt");
        expect(NodeFS.existsSync(NodePath.join(fixture.stateDir, ".secret-store-transition"))).toBe(
          true,
        );
      } else {
        yield* finishOwnedSecretStoreCleanup(fixture);
        yield* Effect.scoped(shared);
        expect(NodeFS.existsSync(NodePath.join(fixture.stateDir, ".secret-store-transition"))).toBe(
          false,
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("retains a syntactically valid marker temp with a foreign commit identity", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-convert-foreign-next-", {
      createStateDir: true,
    });
    seed(fixture);
    expect(yield* run(fixture, "upgrade", "upgrade_commit:before-rename")).toBe(interruption);
    const next = NodePath.join(fixture.stateDir, "secret-store-layout.json.next");
    const parsed = JSON.parse(NodeFS.readFileSync(next, "utf8")) as {
      candidateDir: { inode: string };
    };
    parsed.candidateDir.inode = "0";
    NodeFS.writeFileSync(next, `${JSON.stringify(parsed)}\n`);
    expect(yield* run(fixture, "recover")).toMatchObject({ reason: "unexpected_marker_temp" });
    expect(NodeFS.existsSync(next)).toBe(true);
  }),
);

// Split the real flushes across cases so each complete cut runs within the test deadline.
const boundaryBatches = 8;
const boundaryCases = (["upgrade", "downgrade"] as const).flatMap((direction) =>
  Array.from({ length: boundaryBatches }, (_, batch) => [direction, batch] as const),
);
it.effect.each(boundaryCases)(
  "recovers every observed %s sync and namespace boundary (batch %i)",
  ([direction, batch]) =>
    Effect.gen(function* () {
      const trace: string[] = [];
      const initial = direction === "upgrade" ? "legacy" : "v2";
      const final = direction === "upgrade" ? "v2" : "legacy";
      const create = Effect.gen(function* () {
        const fixture = yield* acquireIsolatedHomeFixture("t3-convert-all-cuts-", {
          createStateDir: true,
        });
        seed(fixture);
        if (direction === "downgrade")
          expect(yield* run(fixture, "upgrade")).toMatchObject({ action: initial });
        return fixture;
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* create;
          expect(yield* run(fixture, direction, undefined, trace)).toMatchObject({ action: final });
        }),
      );
      const published = trace.indexOf(`${direction}_commit:after-rename`);
      expect(published).toBeGreaterThan(0);
      const cuts = [...trace.entries()].filter(([index]) => index % boundaryBatches === batch);
      expect(cuts.length).toBeGreaterThan(0);
      for (const [index, boundary] of cuts) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const fixture = yield* create;
            expect(yield* run(fixture, direction, index), `${index}: ${boundary}`).toBe(
              interruption,
            );
            const layout = index >= published ? final : initial;
            expect(yield* run(fixture, "recover"), `${index}: ${boundary}`).toMatchObject({
              action: layout,
            });
            expect(yield* run(fixture, "recover")).toMatchObject({ action: layout });
          }),
        );
      }
      yield* Console.log(`${direction}: recovered ${cuts.length} observed boundary cuts.`);
    }),
);

it.effect("refuses a concurrent layout borrower before writing conversion state", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-convert-active-lease-", {
      createStateDir: true,
    });
    seed(fixture);
    const shared = yield* Effect.acquireRelease(
      Effect.sync(() =>
        acquireLayoutLocks(fixture.stateDir, [], {
          mode: "shared",
          busyTimeoutMs: 0,
          createIfMissing: true,
        }),
      ),
      (lease) => Effect.sync(lease.release),
    );
    expect(() =>
      acquireLayoutLocks(shared.stateDir, [], {
        mode: "exclusive",
        busyTimeoutMs: 0,
      }),
    ).toThrow(/already held/);
    expect(yield* Effect.promise(() => statusSecretStore(fixture))).toMatchObject({
      action: "legacy",
    });
    expect(NodeFS.existsSync(NodePath.join(fixture.baseDir, "private-keys"))).toBe(false);
  }),
);

it.effect(
  "uses legacy compatibility for untouched homes and the native observer for marked homes",
  () =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-convert-aliased-", {
        createBaseDir: true,
      });
      const target = NodePath.join(fixture.fixtureRoot, "independent-state");
      NodeFS.mkdirSync(target, { mode: 0o700 });
      NodeFS.symlinkSync(target, fixture.stateDir);
      expect(yield* Effect.promise(() => statusSecretStore(fixture))).toMatchObject({
        action: "legacy",
      });
      expect(NodeFS.readdirSync(target)).toEqual([]);
      NodeFS.writeFileSync(
        NodePath.join(target, "secret-store-layout.json"),
        '{"version":1,"phase":"legacy"}',
        {
          mode: 0o600,
        },
      );
      expect(yield* Effect.promise(() => statusSecretStore(fixture))).toMatchObject({
        action: { refuse: "unsafe_home" },
      });
      const supportedPath = yield* acquireIsolatedHomeFixture("t3-convert-unqualified-", {
        createStateDir: true,
      });
      expect(
        yield* Effect.promise(() => statusSecretStore({ ...supportedPath, platform: "win32" })),
      ).toMatchObject({
        action: "legacy",
      });
      expect(NodeFS.readdirSync(supportedPath.stateDir)).toEqual([]);
      NodeFS.writeFileSync(
        NodePath.join(supportedPath.stateDir, "secret-store-layout.json"),
        '{"version":1,"phase":"legacy"}',
        {
          mode: 0o600,
        },
      );
      expect(
        yield* Effect.promise(() => statusSecretStore({ ...supportedPath, platform: "win32" })),
      ).toMatchObject({
        action: { refuse: "unsupported_filesystem" },
      });
      expect(NodeFS.readdirSync(supportedPath.stateDir)).toEqual(["secret-store-layout.json"]);
    }),
);

it.effect("a disk-full interruption leaves the original intact and permits an explicit retry", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-convert-no-space-", {
      createStateDir: true,
    });
    const original = seed(fixture);
    const full = Object.assign(new Error("synthetic filesystem space error"), { code: "ENOSPC" });
    const error = yield* Effect.promise(async () => {
      const lease = acquireLayoutLocks(fixture.stateDir, [], {
        mode: "exclusive",
        busyTimeoutMs: 0,
        createIfMissing: true,
      });
      try {
        return await runFixtureTransition({
          ...fixture,
          command: "upgrade",
          lease,
          fault: (boundary) => {
            if (boundary === "upgrade-stage-record:before-sync") throw full;
          },
        });
      } catch (error) {
        return error;
      } finally {
        lease.release();
      }
    });
    expect(error).toBe(full);
    expect(yield* run(fixture, "recover")).toMatchObject({ action: "legacy" });
    expect(
      NodeFS.readFileSync(NodePath.join(fixture.stateDir, "secrets", record)).equals(original),
    ).toBe(true);
    expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
  }),
);

it.effect("an abort during staging stops at the journal boundary and permits recovery", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-convert-abort-", {
      createStateDir: true,
    });
    const original = seed(fixture);
    // @effect-diagnostics-next-line abortControllerInEffect:off -- Inject cancellation at the raw filesystem seam.
    const cancellation = new AbortController();
    const aborted = yield* Effect.promise(async () => {
      const lease = acquireLayoutLocks(fixture.stateDir, [], {
        mode: "exclusive",
        busyTimeoutMs: 0,
        createIfMissing: true,
      });
      try {
        return await runFixtureTransition({
          ...fixture,
          command: "upgrade",
          lease,
          signal: cancellation.signal,
          fault: (boundary) => {
            if (boundary === "upgrade-stage-record:before-sync") cancellation.abort();
          },
        });
      } catch (error) {
        return error;
      } finally {
        lease.release();
      }
    });
    expect(aborted).toMatchObject({ name: "AbortError" });
    expect(yield* Effect.promise(() => statusSecretStore(fixture))).toMatchObject({
      phase: "upgrade_prepare",
      action: "abort-upgrade",
    });
    expect(yield* run(fixture, "recover")).toMatchObject({ action: "legacy" });
    expect(
      NodeFS.readFileSync(NodePath.join(fixture.stateDir, "secrets", record)).equals(original),
    ).toBe(true);
  }),
);
