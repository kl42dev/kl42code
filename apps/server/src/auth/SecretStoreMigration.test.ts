// @effect-diagnostics nodeBuiltinImport:off - Fault fixtures inspect disposable filesystem images directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import { holdServerOwnershipLock } from "../serverOwnership.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";

import * as SecretStoreAdmission from "./SecretStoreAdmission.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import { acquireLayoutLocks } from "./SecretStoreLock.ts";
import { classifySecretStoreLayout } from "./secretStoreLayout.ts";
import {
  finishOwnedSecretStoreCleanup,
  runSecretStoreTransition,
  statusSecretStore,
  verifyAdmittedSecretStoreAtStartup,
} from "./SecretStoreMigration.ts";
import {
  buildHistoricalSecretStoreRuntime,
  L3_SECRET_STORE_BASE,
  secretStoreRepository,
} from "./secretStoreHistoricalRuntime.testkit.ts";
import {
  acquireIsolatedHomeFixture,
  makeIsolatedServerConfig,
  type IsolatedHomeFixture,
} from "./secretStoreIsolation.testkit.ts";

const record = "fixture-record.bin";
const alternate = "empty.bin";
const mtime = 1691051445;
const interruption = new Error("fixture interruption");

it.effect.each([
  ["legacy", "legacy", "legacy", undefined],
  ["wide marker", "unsafe_layout", { refuse: "invalid_journal" }, "invalid_journal"],
  ["owned first marker", "legacy_cleanup", "discard-marker-temp", undefined],
  ["owned key temp", "legacy_cleanup", "discard-key-temp", undefined],
  [
    "foreign cleanup temp",
    "unsafe_layout",
    { refuse: "unexpected_marker_temp" },
    "unexpected_marker_temp",
  ],
  ["v2", "v2", "v2", undefined],
  ["corrupt record", "v2", { refuse: "record_corrupt" }, undefined],
] as const)(
  "cheap and deep decisions over the same %s image",
  ([scenario, status, action, reason]) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-layout-image-", {
        createStateDir: true,
      });
      seed(fixture);
      const marker = NodePath.join(fixture.stateDir, "secret-store-layout.json");
      switch (scenario) {
        case "wide marker":
          NodeFS.writeFileSync(marker, '{"version":1,"phase":"legacy"}\n', { mode: 0o644 });
          break;
        case "owned first marker":
          expect(yield* run(fixture, "upgrade", "upgrade_prepare-marker:after-partial-write")).toBe(
            interruption,
          );
          break;
        case "owned key temp":
          expect(yield* run(fixture, "upgrade", "key-file:after-partial-write")).toBe(interruption);
          break;
        case "foreign cleanup temp":
          expect(yield* run(fixture, "upgrade", "v2_cleanup:after-rename")).toBe(interruption);
          NodeFS.writeFileSync(`${marker}.next`, "foreign", { mode: 0o600 });
          break;
        case "v2":
        case "corrupt record":
          expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });
          if (scenario === "corrupt record") {
            NodeFS.writeFileSync(
              NodePath.join(fixture.stateDir, "secrets-v2", record),
              "changed fixture",
            );
          }
          break;
        case "legacy":
          break;
      }
      expect(yield* Effect.promise(() => statusSecretStore(fixture))).toMatchObject({ action });
      const layout = classifySecretStoreLayout(fixture.stateDir);
      expect(layout.status).toBe(status);
      expect(layout.reason).toBe(reason);
    }),
);

it.effect("read-only admission falls back on a sealed home without a lock", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-no-sealed-lock-", {
      createStateDir: true,
    });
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
      NodeFS.rmdirSync(operation);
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
  cut?: string | number,
  trace?: string[],
) {
  return Effect.promise(async () => {
    const lease = acquireLayoutLocks(fixture.stateDir, [], {
      mode: "exclusive",
      busyTimeoutMs: 0,
      createIfMissing: true,
    });
    try {
      let boundaryIndex = 0;
      return await runSecretStoreTransition({
        ...fixture,
        command,
        lease,
        fault: (boundary) => {
          trace?.push(boundary);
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
  ["U5", "park-v1:after-rename", "v2"],
  ["U6", "upgrade-fence:before-sync", "v2"],
  ["U6", "upgrade-fence:after-create", "v2"],
  ["U6", "upgrade-fence:after-partial-write", "v2"],
  ["U6", "publish-fence:after-rename", "v2"],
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
  ["Down 3", "park-fence:after-rename", "legacy"],
  ["Down 4", "publish-v1:after-rename", "legacy"],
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
  ["remove-key", "key_missing"],
  ["corrupt-target", "record_corrupt"],
  ["remove-target-record", "manifest_mismatch"],
  ["change-target-mtime", "manifest_mismatch"],
  ["old-writer", "conflicting_paths"],
  ["replace-park", "identity_mismatch"],
  ["remove-park-before-retirement", "missing_image"],
])("keeps the original and the published marker when %s", ([damage, reason]) =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-convert-conflict-", {
      createStateDir: true,
    });
    seed(fixture);
    const cut = damage === "old-writer" ? "park-v1:after-rename" : "v2_cleanup:after-rename";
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
    if (damage === "old-writer")
      NodeFS.mkdirSync(NodePath.join(fixture.stateDir, "secrets"), { mode: 0o700 });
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

it.live(
  "the runtime from the base commit refuses V2 and reads current records after downgrade",
  (context) =>
    Effect.gen(function* () {
      const fixture = yield* acquireIsolatedHomeFixture("t3-vault-old-reader-", {
        createStateDir: true,
      });
      const build = yield* Effect.promise(() =>
        buildHistoricalSecretStoreRuntime(fixture, L3_SECRET_STORE_BASE),
      );
      if (build === undefined)
        return context.skip(`Pinned commit ${L3_SECRET_STORE_BASE} is absent from this checkout.`);
      const { server, entry } = build;
      const execute = NodeUtil.promisify(NodeChildProcess.execFile);
      const env = fixture.childEnv({ T3CODE_PORT: "3773" });
      const sentinel = NodePath.join(fixture.fixtureRoot, "forbid-listener.mjs");
      NodeFS.writeFileSync(
        sentinel,
        `import net from "node:net";
net.Server.prototype.listen = () => { throw new Error("fixture attempted to listen"); };
globalThis.fetch = async (input) => {
  if (String(input) !== "http://127.0.0.1:3773/.well-known/t3/environment") {
    throw new Error("fixture attempted an unexpected fetch");
  }
  return Response.json({
    environmentId: "vault-fixture",
    label: "Vault fixture",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.1.11",
    orchestrationProtocolVersion: 2,
    capabilities: { repositoryIdentity: true },
  });
};
`,
        { mode: 0o600 },
      );

      const currentEntry = NodePath.join(secretStoreRepository, "apps", "server", "src", "bin.ts");
      const old = (entryPath: string, args: ReadonlyArray<string>) =>
        Effect.promise(async () => {
          try {
            const result = await execute(
              process.execPath,
              ["--import", sentinel, entryPath, ...args],
              { env, cwd: fixture.fixtureRoot },
            );
            return { code: 0, stdout: result.stdout, diagnostic: "" };
          } catch (error) {
            const child = error as NodeChildProcess.ExecFileException & {
              readonly stderr?: string;
            };
            return {
              code: typeof child.code === "number" ? child.code : -1,
              stdout: "",
              diagnostic: `${typeof child.stderr === "string" ? child.stderr : ""}
${"stdout" in child && typeof child.stdout === "string" ? child.stdout : ""}`,
            };
          }
        });

      const version = yield* old(entry, ["secrets-store", "capabilities", "--json"]);
      expect(version.code).toBe(0);
      expect(JSON.parse(version.stdout)).toEqual({ secretStoreReadVersions: [1] });

      const missing = yield* old(currentEntry, ["secrets-store", "upgrade", "--base-dir", "  "]);
      expect(missing.code).not.toBe(0);
      expect(missing.diagnostic.includes("Pass an explicit --base-dir")).toBe(true);
      expect(NodeFS.readdirSync(fixture.stateDir)).toEqual([]);

      const original = seed(fixture);
      const identity = "72b69026-0244-406a-9c3d-a6d7f5502280";
      NodeFS.writeFileSync(NodePath.join(fixture.stateDir, "environment-id"), identity, {
        mode: 0o600,
      });
      const keyPair = NodeCrypto.generateKeyPairSync("ed25519");
      const exported = keyPair.privateKey.export({ format: "der", type: "pkcs8" });
      const legacy = NodePath.join(fixture.stateDir, "secrets");
      try {
        NodeFS.writeFileSync(
          NodePath.join(legacy, "cloud-link-ed25519-private-key.bin"),
          exported,
          {
            mode: 0o600,
          },
        );
      } finally {
        exported.fill(0);
      }
      const challenge = Buffer.from("vault-continuity-fixture");
      const originalSignature = NodeCrypto.sign(null, challenge, keyPair.privateKey);
      const peerLink = Buffer.from([8, 2, 5, 1]);
      NodeFS.writeFileSync(
        NodePath.join(legacy, "cloud-relay-environment-credential.bin"),
        peerLink,
        {
          mode: 0o600,
        },
      );
      expect(yield* run(fixture, "upgrade")).toMatchObject({ action: "v2" });

      const flags = ["--base-dir", fixture.baseDir];
      const serve = yield* old(entry, ["serve", ...flags, "--port", "3773", "--no-browser"]);
      const runtimePath = NodePath.join(fixture.stateDir, "server-runtime.json");
      yield* persistServerRuntimeState({
        path: runtimePath,
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3773,
        }),
      });
      const pairing = yield* old(entry, ["pair", ...flags]);
      NodeFS.unlinkSync(runtimePath);
      const auth = yield* old(entry, ["auth", "pairing", "create", ...flags]);
      expect(
        serve.code,
        serve.diagnostic
          .match(
            /(?:Error \[ERR_[A-Z_]+\]|Cannot find module '[^']+'|Unknown [^\n]*|Could not [^\n]*)/g,
          )
          ?.join(" | "),
      ).toBe(79);
      for (const [command, result] of [
        ["serve", serve],
        ["pair", pairing],
        ["auth", auth],
      ] as const) {
        expect(result.code, command).not.toBe(0);
        expect(
          /secret.store layout|unsupported_layout/.test(result.diagnostic),
          command +
            " " +
            (result.diagnostic
              .match(
                /SecretStoreAdmissionError|UserError|Unknown flag[^\n]*|Unrecognized[^\n]*|Could not[^\n]*|usage:.*|not supported[^\n]*|unsupported_layout/gi,
              )
              ?.join(" | ") ?? ""),
        ).toBe(true);
        expect(result.diagnostic.includes("fixture attempted to listen")).toBe(false);
      }
      expect(NodeFS.existsSync(NodePath.join(fixture.stateDir, "statev2.sqlite"))).toBe(false);

      const configuration = yield* makeIsolatedServerConfig(fixture);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* ServerSecretStore.make;
          const bytes = Option.getOrThrow(yield* store.get("cloud-link-ed25519-private-key"));
          try {
            const restoredKey = NodeCrypto.createPrivateKey({
              key: Buffer.from(bytes),
              format: "der",
              type: "pkcs8",
            });
            expect(NodeCrypto.sign(null, challenge, restoredKey).equals(originalSignature)).toBe(
              true,
            );
          } finally {
            bytes.fill(0);
          }
          expect(
            Buffer.from(
              Option.getOrThrow(yield* store.get("cloud-relay-environment-credential")),
            ).equals(peerLink),
          ).toBe(true);
          expect(
            Buffer.from(Option.getOrThrow(yield* store.get(record.slice(0, -4)))).equals(original),
          ).toBe(true);
          yield* store.set(record.slice(0, -4), Buffer.from([9, 6, 8]));
          yield* store.remove(alternate.slice(0, -4));
          yield* store.create("added", Buffer.from([7, 4, 3]));
        }),
      ).pipe(Effect.provideService(ServerConfig.ServerConfig, configuration));

      const deliveryRoot = NodePath.join(fixture.stateDir, "secret-request-files");
      NodeFS.mkdirSync(deliveryRoot, { mode: 0o700 });
      const delivery = NodePath.join(deliveryRoot, "fixture-delivery");
      NodeFS.writeFileSync(delivery, "synthetic delivery", { mode: 0o600 });
      expect(yield* run(fixture, "downgrade")).toMatchObject({ action: "legacy" });
      expect(NodeFS.existsSync(delivery)).toBe(true);
      expect(
        NodeFS.readFileSync(NodePath.join(fixture.stateDir, "environment-id"), "utf8") === identity,
      ).toBe(true);

      const reader = NodePath.join(server, "verify-legacy.mjs");
      NodeFS.writeFileSync(
        reader,
        `
import * as Services from "@effect/platform-node/NodeServices";
import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Config from "./src/config.ts";
import * as Store from "./src/auth/ServerSecretStore.ts";
import { makeIsolatedServerConfig } from "./src/auth/secretStoreIsolation.testkit.ts";
const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const config = yield* makeIsolatedServerConfig({
    fixtureRoot: process.argv[2],
    baseDir: process.env.T3CODE_HOME,
  });
  const store = yield* Store.make.pipe(Effect.provideService(Config.ServerConfig, config));
  const read = (name) => Effect.map(store.get(name), Option.getOrThrow);
  const bytes = yield* read("cloud-link-ed25519-private-key");
  const der = Buffer.from(bytes);
  try {
    const key = NodeCrypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    const signature = NodeCrypto.sign(null, Buffer.from("vault-continuity-fixture"), key);
    return {
      signature: signature.toString("hex") === process.argv[3],
      credential: Buffer.from(yield* read("cloud-relay-environment-credential")).equals(Buffer.from([8,2,5,1])),
      changed: Buffer.from(yield* read("fixture-record")).equals(Buffer.from([9,6,8])),
      added: Buffer.from(yield* read("added")).equals(Buffer.from([7,4,3])),
      deleted: Option.isNone(yield* store.get("empty")),
    };
  } finally { der.fill(0); bytes.fill(0); }
})).pipe(Effect.provide(Layer.mergeAll(Services.layer, EffectNodeCrypto.layer))));
process.stdout.write(JSON.stringify(result));
`,
        { mode: 0o600 },
      );
      const result = yield* old(reader, [fixture.fixtureRoot, originalSignature.toString("hex")]);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        signature: true,
        credential: true,
        changed: true,
        added: true,
        deleted: true,
      });
      yield* Console.log(
        "Pinned base: serve exited 79 before listen; pair and auth refused before SQLite; legacy reader verified signature, peer credential and current records after downgrade.",
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, EffectNodeCrypto.layer))),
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

it.effect.each(["upgrade", "downgrade"] as const)(
  "recovers every observed %s sync and namespace boundary",
  (direction) =>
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
      for (const [index, boundary] of trace.entries()) {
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
      yield* Console.log(`${direction}: recovered ${trace.length} observed boundary cuts.`);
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

it.effect("refuses an aliased state directory and unsupported platform", () =>
  Effect.gen(function* () {
    const fixture = yield* acquireIsolatedHomeFixture("t3-convert-aliased-", {
      createBaseDir: true,
    });
    const target = NodePath.join(fixture.fixtureRoot, "independent-state");
    NodeFS.mkdirSync(target, { mode: 0o700 });
    NodeFS.symlinkSync(target, fixture.stateDir);
    expect(yield* Effect.promise(() => statusSecretStore(fixture))).toMatchObject({
      action: { refuse: "unsafe_home" },
    });
    expect(NodeFS.readdirSync(target)).toEqual([]);
    const supportedPath = yield* acquireIsolatedHomeFixture("t3-convert-unqualified-", {
      createStateDir: true,
    });
    expect(
      yield* Effect.promise(() => statusSecretStore({ ...supportedPath, platform: "win32" })),
    ).toMatchObject({
      action: { refuse: "unsupported_filesystem" },
    });
    expect(NodeFS.readdirSync(supportedPath.stateDir)).toEqual([]);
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
        return await runSecretStoreTransition({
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
        return await runSecretStoreTransition({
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
