// @effect-diagnostics-next-line nodeBuiltinImport:off -- Tests run the real offline CLI in an isolated process.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The pre-Vault schema fixture preserves a historical session digest.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Tests inspect only disposable key file topology.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Key file fixtures are anchored to their canonical parent.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";
import { vi } from "vite-plus/test";

import * as RelayDb from "../db.ts";
import * as AuditReader from "./AuditReader.ts";
import * as Database from "./Database.ts";
import * as LocalAuth from "./LocalAuth.ts";
import * as Teams from "./Teams.ts";
import * as VaultAudit from "./VaultAudit.ts";
import * as VaultKeyring from "./VaultKeyring.ts";
import { layerTestDatabase, migrateThrough } from "./testDatabase.ts";
import {
  assertVaultFileTarget,
  decodeVaultRing,
  decodeVaultCanary,
  encodeVaultCanary,
  maximumCanaryBytes,
  maximumRingBytes,
  readVaultFile,
} from "./vaultKeyFiles.ts";

const childPath = process.env["PATH"];

const fixturePaths = Effect.fn("VaultKeyringFixture.paths")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = NodeFS.realpathSync(yield* fs.makeTempDirectoryScoped());
  for (const name of ["staged", "live", "home", "base", "config", "run", "tmp"]) {
    NodeFS.mkdirSync(NodePath.join(root, name), { mode: 0o700 });
  }
  return {
    root,
    ring: NodePath.join(root, "staged", "keyring.json"),
    canary: NodePath.join(root, "staged", "canary.json"),
    live: NodePath.join(root, "live", "keyring.json"),
    liveFile: NodePath.join(root, "live", "keyring.json"),
    signerFile: undefined,
    env: {
      PATH: childPath,
      HOME: NodePath.join(root, "home"),
      T3CODE_HOME: NodePath.join(root, "base"),
      XDG_CONFIG_HOME: NodePath.join(root, "config"),
      XDG_RUNTIME_DIR: NodePath.join(root, "run"),
      TMPDIR: NodePath.join(root, "tmp"),
      WS_CONNECT_VAULT_KEY_FILE: NodePath.join(root, "live", "keyring.json"),
    },
  };
});

it("enforces printable operator labels within the UTF-8 byte limit", () => {
  for (const label of ["a", "é".repeat(32)]) expect(VaultAudit.isOperatorLabel(label)).toBe(true);
  for (const label of ["", "  ", "\u2003", "é".repeat(33), "a\n", "a\x1b", "a\x85", "a\0"]) {
    expect(VaultAudit.isOperatorLabel(label)).toBe(false);
  }
});

it("rejects malformed or oversized canary records", () => {
  const valid = encodeVaultCanary({
    keyId: "00000000-0000-4000-8000-000000000001",
    nonce: Buffer.alloc(12),
    ciphertext: Buffer.alloc(48),
  }).toString("utf8");
  expect(decodeVaultCanary(Buffer.from(valid)).nonce.byteLength).toBe(12);
  for (const malformed of [
    valid.replace('"nonce":', '"extra":null,"nonce":'),
    valid.replace('"nonce":', '"nonce":"","nonce":'),
    valid.replace('AAAAAAAAAAAAAAAA"', 'AAAA"'),
    valid + "\n",
    " ".repeat(maximumCanaryBytes + 1),
  ]) {
    expect(() => decodeVaultCanary(Buffer.from(malformed))).toThrow(
      "not a supported canonical canary",
    );
  }
});

describe("first Vault key", () => {
  it.live("prepares generation one entirely offline and refuses the configured live path", () =>
    Effect.gen(function* () {
      const fixture = yield* fixturePaths();
      const entryPoint = NodeURL.fileURLToPath(new URL("./main.ts", import.meta.url));
      function prepare(outRing: string, livePath = fixture.live) {
        const child = NodeChildProcess.spawnSync(
          process.execPath,
          [
            entryPoint,
            "vault-provision",
            "prepare",
            "--out-ring",
            outRing,
            "--out-canary",
            fixture.canary,
          ],
          {
            cwd: fixture.root,
            env: { ...fixture.env, WS_CONNECT_VAULT_KEY_FILE: livePath },
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        expect(child.error).toBeUndefined();
        return { status: child.status, output: child.stdout + child.stderr };
      }

      expect(prepare(fixture.live).status).toBe(1);
      expect(prepare(NodePath.join(NodePath.dirname(fixture.live), "KEYRING.JSON")).status).toBe(1);
      expect(NodeFS.existsSync(fixture.live)).toBe(false);
      expect(NodeFS.existsSync(fixture.canary)).toBe(false);
      const alias = NodePath.join(fixture.root, "live-alias");
      NodeFS.symlinkSync(NodePath.dirname(fixture.live), alias);
      expect(prepare(fixture.live, NodePath.join(alias, "keyring.json")).status).toBe(1);
      expect(NodeFS.existsSync(fixture.live)).toBe(false);
      const reserved = NodePath.join(fixture.root, "reserved");
      NodeFS.writeFileSync(reserved, "fixture", { mode: 0o600 });
      NodeFS.linkSync(reserved, fixture.ring);
      expect(prepare(fixture.ring, reserved).output).toContain("at separate paths");
      NodeFS.unlinkSync(fixture.ring);

      expect(prepare(fixture.ring).status).toBe(0);
      expect(NodeFS.statSync(fixture.ring).mode & 0o777).toBe(0o600);
      expect(NodeFS.statSync(fixture.canary).mode & 0o777).toBe(0o600);
      expect(NodeFS.existsSync(fixture.live)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    ["ß", "ss"],
    ["Σ", "ς"],
    ["σ", "ς"],
    ["µ", "μ"],
    ["ſ", "s"],
    ["ϑ", "θ"],
    ["ϕ", "φ"],
    ["ﬁ", "fi"],
  ])("separates the %s staged name from the live %s directory entry", (staged, live) =>
    Effect.gen(function* () {
      const fixture = yield* fixturePaths();
      const ringFile = NodePath.join(NodePath.dirname(fixture.live), staged + ".json");
      const liveFile = NodePath.join(NodePath.dirname(fixture.live), live + ".json");
      const result = yield* Effect.result(
        VaultKeyring.prepare({
          ringFile,
          liveFile,
          canaryFile: fixture.canary,
          signerFile: undefined,
        }),
      );
      expect(result._tag).toBe("Failure");
      expect(NodeFS.existsSync(ringFile)).toBe(false);
      expect(NodeFS.existsSync(fixture.canary)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "separates staging from live parent aliases and signer paths containing symlink/..",
    () =>
      Effect.gen(function* () {
        const fixture = yield* fixturePaths();
        const parent = NodePath.join(fixture.root, "ss-dir");
        const subdirectory = NodePath.join(parent, "sub");
        NodeFS.mkdirSync(parent, { mode: 0o700 });
        NodeFS.mkdirSync(subdirectory, { mode: 0o700 });
        NodeFS.symlinkSync(subdirectory, NodePath.join(fixture.root, "link"));
        NodeFS.symlinkSync(parent, NodePath.join(fixture.root, "parent-alias"));
        const ringFile = NodePath.join(parent, "ring.json");
        const foldedParent = NodePath.join(fixture.root, "ß-dir");
        const paths: Array<[string, string | undefined]> = [
          [NodePath.join(fixture.root, "parent-alias", "live.json"), undefined],
          [fixture.live, fixture.root + "/link/../signer.pem"],
          [fixture.root + "/link/../live.json", undefined],
        ];
        if (NodeFS.existsSync(foldedParent)) {
          paths.push([NodePath.join(foldedParent, "live.json"), undefined]);
        }
        for (const [liveFile, signerFile] of paths) {
          const result = yield* Effect.result(
            VaultKeyring.prepare({
              ringFile,
              liveFile,
              signerFile,
              canaryFile: fixture.canary,
            }),
          );
          expect(result._tag).toBe("Failure");
          expect(NodeFS.existsSync(ringFile)).toBe(false);
          expect(NodeFS.existsSync(fixture.canary)).toBe(false);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses aliased output names without leaving a partial pair", () =>
    Effect.gen(function* () {
      const fixture = yield* fixturePaths();
      const parent = NodePath.dirname(fixture.ring);
      const probe = NodePath.join(fixture.root, "entry-probe");
      NodeFS.mkdirSync(probe, { mode: 0o700 });
      NodeFS.writeFileSync(NodePath.join(probe, "ß.json"), "");
      const folded = NodeFS.existsSync(NodePath.join(probe, "ss.json"));
      const ringFile = NodePath.join(parent, "ß.json");
      const canaryFile = folded ? NodePath.join(parent, "ss.json") : ringFile;
      const result = yield* Effect.result(
        VaultKeyring.prepare({
          ringFile,
          canaryFile,
          liveFile: fixture.live,
          signerFile: undefined,
        }),
      );
      expect(result._tag).toBe("Failure");
      expect(NodeFS.readdirSync(parent)).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses to stage the Vault ring over the configured Team Host signer", () =>
    Effect.gen(function* () {
      const fixture = yield* fixturePaths();
      NodeFS.writeFileSync(fixture.ring, "fixture signer", { mode: 0o600 });
      const result = yield* Effect.result(
        VaultKeyring.prepare({
          ringFile: fixture.ring,
          canaryFile: fixture.canary,
          liveFile: fixture.live,
          signerFile: fixture.ring,
        }),
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { message: expect.stringContaining("Team Host signer at separate paths") },
      });
      expect(NodeFS.readFileSync(fixture.ring, "utf8")).toBe("fixture signer");
      expect(NodeFS.existsSync(fixture.canary)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("resumes the exact staging pair across the file and commit cuts", () =>
    Effect.gen(function* () {
      yield* Database.migrate;
      const fixture = yield* fixturePaths();
      const { $client: sql } = yield* RelayDb.RelayDb;
      const ready = VaultKeyring.verify(fixture.live, undefined);
      const activate = VaultKeyring.activate({
        ...fixture,
        ringFile: fixture.ring,
        canaryFile: fixture.canary,
        operatorLabel: "fixture-operator",
      });
      const prepared = yield* VaultKeyring.prepare({
        ...fixture,
        ringFile: fixture.ring,
        canaryFile: fixture.canary,
      });
      const state = sql`
        SELECT lifecycle, authority_mode, active_kek_id, kek_generation::text AS generation
        FROM ws_vault_state
      `;
      const before = yield* state;
      expect(before).toEqual([
        {
          lifecycle: "unprovisioned",
          authority_mode: "disabled",
          active_kek_id: null,
          generation: "0",
        },
      ]);
      expect(NodeFS.existsSync(fixture.live)).toBe(false);
      expect(yield* Effect.result(ready)).toMatchObject({
        _tag: "Failure",
        failure: { message: expect.stringContaining("Vault is unprovisioned") },
      });
      const serve = VaultKeyring.verify(fixture.live, undefined, "serve");
      expect((yield* serve).witness).toBeUndefined();

      yield* sql`
        CREATE FUNCTION refuse_vault_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'fixture failure before the provisioning commit';
        END;
        $$
      `;
      yield* sql`
        CREATE TRIGGER before_vault_commit BEFORE INSERT ON ws_vault_audit_events
        FOR EACH ROW EXECUTE FUNCTION refuse_vault_audit()
      `;
      expect((yield* Effect.result(activate))._tag).toBe("Failure");
      expect(yield* state).toEqual(before);
      expect(yield* sql`SELECT count(*)::integer AS count FROM ws_vault_kek_canaries`).toEqual([
        { count: 0 },
      ]);
      expect(NodeFS.existsSync(fixture.live)).toBe(true);
      expect(yield* Effect.result(serve)).toMatchObject({
        _tag: "Failure",
        failure: { message: expect.stringContaining("Resume the interrupted Vault activation") },
      });
      const installed = NodeFS.readFileSync(fixture.live);
      const staged = NodeFS.readFileSync(fixture.ring);
      try {
        expect(installed.equals(staged)).toBe(true);
      } finally {
        installed.fill(0);
        staged.fill(0);
      }

      const anotherRing = NodePath.join(fixture.root, "staged", "another-ring.json");
      const anotherCanary = NodePath.join(fixture.root, "staged", "another-canary.json");
      yield* VaultKeyring.prepare({ ...fixture, ringFile: anotherRing, canaryFile: anotherCanary });
      expect(
        yield* Effect.result(
          VaultKeyring.activate({
            ...fixture,
            ringFile: anotherRing,
            canaryFile: anotherCanary,
            operatorLabel: "another-fixture",
          }),
        ),
      ).toMatchObject({
        _tag: "Failure",
        failure: { message: expect.stringContaining("differs from the staged keyring") },
      });
      expect(yield* state).toEqual(before);
      yield* sql`DROP TRIGGER before_vault_commit ON ws_vault_audit_events`;

      const liveParent = NodeFS.statSync(NodePath.dirname(fixture.live), { bigint: true });
      const syncFile = NodeFS.fsyncSync;
      const nodeFileSystem = process.getBuiltinModule("node:fs")!;
      const interruptSync = vi
        .spyOn(nodeFileSystem, "fsyncSync")
        .mockImplementation((descriptor) => {
          const stat = NodeFS.fstatSync(descriptor, { bigint: true });
          if (stat.dev === liveParent.dev && stat.ino === liveParent.ino) {
            throw new Error("fixture failure syncing the published directory");
          }
          syncFile(descriptor);
        });
      NodeModule.syncBuiltinESMExports();
      try {
        expect((yield* Effect.result(activate))._tag).toBe("Failure");
      } finally {
        interruptSync.mockRestore();
        NodeModule.syncBuiltinESMExports();
      }
      expect(yield* state).toEqual(before);

      const lostReply = yield* Effect.result(
        activate.pipe(Effect.andThen(Effect.fail("reply lost"))),
      );
      expect(lostReply).toMatchObject({ _tag: "Failure", failure: "reply lost" });
      expect((yield* ready).status).toEqual(prepared);
      expect(yield* activate).toEqual(prepared);
      expect(yield* sql`SELECT action, operator_label FROM ws_vault_audit_events`).toEqual([
        { action: "key_activate", operator_label: "fixture-operator" },
      ]);
      expect(yield* state).toEqual([
        {
          lifecycle: "ready",
          authority_mode: "disabled",
          active_kek_id: prepared.activeKeyId,
          generation: "1",
        },
      ]);

      yield* sql`UPDATE ws_vault_state SET kek_generation = 2`;
      expect((yield* Effect.result(ready))._tag).toBe("Failure");
      yield* sql`UPDATE ws_vault_state SET kek_generation = 1`;

      const extra = "00000000-0000-4000-8000-000000000001";
      yield* sql`
        INSERT INTO ws_vault_kek_canaries (kek_id, nonce, ciphertext)
        VALUES (${extra}, decode(repeat('00', 12), 'hex'), decode(repeat('00', 48), 'hex'))
      `;
      expect((yield* Effect.result(ready))._tag).toBe("Failure");
      yield* sql`DELETE FROM ws_vault_kek_canaries WHERE kek_id = ${extra}`;
      expect((yield* ready).status).toEqual(prepared);

      NodeFS.renameSync(fixture.live, NodePath.join(fixture.root, "live", "parked.json"));
      expect((yield* Effect.result(ready))._tag).toBe("Failure");
      expect((yield* Effect.result(activate))._tag).toBe("Failure");
      expect(NodeFS.existsSync(fixture.live)).toBe(false);
    }).pipe(Effect.provide(layerTestDatabase)),
  );

  it.effect.each(["state SELECT", "public USAGE"] as const)(
    "reports missing serving grants for %s",
    (missing) =>
      Effect.gen(function* () {
        yield* Database.migrate;
        const { $client: sql } = yield* RelayDb.RelayDb;
        yield* sql`CREATE ROLE partial_runtime`;
        yield* sql`GRANT USAGE ON SCHEMA drizzle TO partial_runtime`;
        yield* sql`GRANT SELECT ON drizzle.__drizzle_migrations TO partial_runtime`;
        if (missing === "public USAGE") {
          yield* sql`REVOKE USAGE ON SCHEMA public FROM PUBLIC`;
          yield* sql`GRANT SELECT, UPDATE ON ws_vault_state TO partial_runtime`;
        }
        const preflight = sql.withTransaction(
          sql`SET LOCAL ROLE partial_runtime`.pipe(
            Effect.andThen(VaultKeyring.verify(undefined, undefined, "serve")),
          ),
        );
        expect(yield* Effect.result(preflight)).toMatchObject({
          _tag: "Failure",
          failure: {
            message: "The WS Connect role is missing required PostgreSQL serving grants.",
          },
        });
      }).pipe(Effect.provide(layerTestDatabase)),
  );

  it.effect("refuses an unprovisioned Vault with invalid state or key path", () =>
    Effect.gen(function* () {
      yield* Database.migrate;
      const fixture = yield* fixturePaths();
      const { $client: sql } = yield* RelayDb.RelayDb;
      const serve = VaultKeyring.verify(undefined, undefined, "serve");
      const expectRefusal = (message: string) => ({
        _tag: "Failure",
        failure: { message: expect.stringContaining(message) },
      });
      for (const liveFile of ["relative-key.json", NodePath.join(fixture.live, "key.json")]) {
        expect(
          yield* Effect.result(VaultKeyring.verify(liveFile, undefined, "serve")),
        ).toMatchObject(expectRefusal("private, owned 0700 directory"));
      }
      expect(
        yield* Effect.result(VaultKeyring.verify(fixture.live, fixture.live, "serve")),
      ).toMatchObject(expectRefusal("at separate paths"));
      NodeFS.mkdirSync(fixture.live, { mode: 0o700 });
      expect(
        yield* Effect.result(VaultKeyring.verify(fixture.live, undefined, "serve")),
      ).toMatchObject(expectRefusal("owned regular file"));
      NodeFS.rmdirSync(fixture.live);
      const liveDirectory = NodePath.dirname(fixture.live);
      NodeFS.chmodSync(liveDirectory, 0o000);
      try {
        expect(
          yield* Effect.result(VaultKeyring.verify(fixture.live, undefined, "serve")),
        ).toMatchObject(expectRefusal("private, owned 0700 directory"));
      } finally {
        NodeFS.chmodSync(liveDirectory, 0o700);
      }
      NodeFS.symlinkSync(fixture.ring, fixture.live);
      expect(
        yield* Effect.result(VaultKeyring.verify(fixture.live, undefined, "serve")),
      ).toMatchObject(expectRefusal("owned regular file"));

      yield* sql`
        INSERT INTO ws_vault_kek_canaries (kek_id, nonce, ciphertext)
        VALUES ('00000000-0000-4000-8000-000000000001', decode(repeat('00', 12), 'hex'),
          decode(repeat('00', 48), 'hex'))
      `;
      expect(yield* Effect.result(serve)).toMatchObject(expectRefusal("state is inconsistent"));
      yield* sql`DELETE FROM ws_vault_kek_canaries`;
      yield* sql`ALTER TABLE ws_vault_state DROP CONSTRAINT ws_vault_state_unprovisioned`;
      yield* sql`UPDATE ws_vault_state SET authority_mode = 'exception'`;
      expect(yield* Effect.result(serve)).toMatchObject(expectRefusal("state is inconsistent"));
      yield* sql`ALTER TABLE ws_vault_state
        DROP CONSTRAINT ws_vault_state_active_generation,
        DROP CONSTRAINT ws_vault_active_canary_fk`;
      yield* sql`UPDATE ws_vault_state SET authority_mode = 'disabled', kek_generation = 1`;
      expect(yield* Effect.result(serve)).toMatchObject(expectRefusal("state is inconsistent"));
      yield* sql`UPDATE ws_vault_state SET kek_generation = 0,
        active_kek_id = '00000000-0000-4000-8000-000000000001'`;
      expect(yield* Effect.result(serve)).toMatchObject(expectRefusal("state is inconsistent"));
      yield* sql`DELETE FROM ws_vault_state`;
      expect(yield* Effect.result(serve)).toMatchObject(expectRefusal("Vault state is missing"));
    }).pipe(Effect.provide(layerTestDatabase)),
  );

  it.effect("binds the verified exception key to the startup restore incarnation", () =>
    Effect.gen(function* () {
      yield* Database.migrate;
      const fixture = yield* fixturePaths();
      const paths = { ...fixture, ringFile: fixture.ring, canaryFile: fixture.canary };
      yield* VaultKeyring.prepare(paths);
      const activated = yield* VaultKeyring.activate({
        ...paths,
        operatorLabel: "fixture-operator",
      });
      const { $client: sql } = yield* RelayDb.RelayDb;
      const incarnation = "00000000-0000-4000-8000-000000000002";
      yield* sql`UPDATE ws_vault_state
        SET authority_mode = 'exception', restore_incarnation = ${incarnation}`;
      const { status, witness } = yield* VaultKeyring.verify(fixture.live, undefined);
      expect(status).toEqual(activated);
      expect(witness?.expectedIncarnation).toBe(incarnation);
    }).pipe(Effect.provide(layerTestDatabase)),
  );

  it.effect("rejects malformed candidate codecs and changed file topology", () =>
    Effect.gen(function* () {
      const fixture = yield* fixturePaths();
      yield* VaultKeyring.prepare({
        ...fixture,
        ringFile: fixture.ring,
        canaryFile: fixture.canary,
      });
      const { bytes, target } = readVaultFile(fixture.ring, maximumRingBytes);
      const text = bytes.toString("utf8");
      try {
        for (const invalid of [
          text.replace('"version":1', '"version":1,"version":1'),
          text.replace('"version":1', '"version":2'),
          text.replace('"version":1', '"version":1,"extra":null'),
          text.replace('"generation":"1"', '"generation":"01"'),
          text.replace('"generation":"1"', '"generation":"9223372036854775808"'),
          text.replace('="}', '"}'),
          text + "\n",
          " ".repeat(maximumRingBytes + 1),
        ]) {
          expect(() => decodeVaultRing(Buffer.from(invalid))).toThrow(
            "not a supported canonical keyring",
          );
        }
      } finally {
        bytes.fill(0);
      }

      const alias = NodePath.join(fixture.root, "symlink");
      NodeFS.symlinkSync(NodePath.dirname(fixture.ring), alias);
      expect(() => readVaultFile(NodePath.join(alias, "keyring.json"), maximumRingBytes)).toThrow(
        "private, owned 0700 directory",
      );
      const link = NodePath.join(fixture.root, "live", "alias.json");
      NodeFS.symlinkSync(fixture.ring, link);
      expect(() => readVaultFile(link, maximumRingBytes)).toThrow("owned regular file");

      NodeFS.chmodSync(fixture.ring, 0o640);
      expect(() => readVaultFile(fixture.ring, maximumRingBytes)).toThrow("mode 0600");
      NodeFS.chmodSync(fixture.ring, 0o600);
      {
        using _owner = vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
        expect(() => readVaultFile(fixture.ring, maximumRingBytes)).toThrow(
          "private, owned 0700 directory",
        );
      }

      const replacement = NodePath.join(fixture.root, "staged", "replacement");
      NodeFS.copyFileSync(fixture.ring, replacement);
      NodeFS.renameSync(replacement, fixture.ring);
      expect(() => assertVaultFileTarget(target)).toThrow("changed");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps ordinary account, Teams and Audit operations working after the pinned upgrade",
    () =>
      Effect.gen(function* () {
        yield* migrateThrough("20261124133716_ws_connect_display_name");
        const { $client: sql } = yield* RelayDb.RelayDb;
        const userId = NodeCrypto.randomUUID();
        const username = "fixture-admin";
        const token = NodeCrypto.randomBytes(32).toString("base64url");
        const accessToken = Redacted.make(token);
        const digest = NodeCrypto.createHash("sha256").update(token).digest("hex");
        yield* sql`
          INSERT INTO ws_connect_users (user_id, username, role, password_hash)
          VALUES (${userId}, ${username}, 'admin', 'historical-fixture-verifier')
        `;
        yield* sql`
          INSERT INTO ws_connect_team_members (team_id, user_id, role)
          SELECT id, ${userId}, 'admin' FROM ws_connect_teams WHERE legacy_default
        `;
        yield* sql`
          INSERT INTO ws_connect_sessions (user_id, token_digest, expires_at)
          VALUES (${userId}, ${digest}, '2100-01-01')
        `;
        yield* Database.migrate;
        const auth = yield* LocalAuth.LocalAuth.pipe(Effect.provide(LocalAuth.layer));
        const fixture = yield* fixturePaths();
        const paths = { ...fixture, ringFile: fixture.ring, canaryFile: fixture.canary };
        yield* VaultKeyring.prepare(paths);
        yield* VaultKeyring.activate({ ...paths, operatorLabel: "fixture-operator" });
        yield* VaultKeyring.verify(fixture.live, undefined);

        expect((yield* auth.session(accessToken)).account.username).toBe(username);
        yield* auth.setDisplayName(accessToken, { displayName: "Fixture Administrator" });
        const teams = yield* Teams.Teams.pipe(
          Effect.provide(Teams.layer),
          Effect.provideService(LocalAuth.LocalAuth, auth),
        );
        const team = yield* teams.createTeam(accessToken, { name: "Team after Vault" });
        expect((yield* teams.listAdminTeams(accessToken)).some(({ id }) => id === team.id)).toBe(
          true,
        );
        const audit = yield* AuditReader.AuditReader.pipe(
          Effect.provide(AuditReader.layer),
          Effect.provideService(LocalAuth.LocalAuth, auth),
        );
        const page = yield* audit.list(accessToken, undefined, { action: "team.create" });
        expect(page.events.some((event) => event.targetId === team.id)).toBe(true);
      }).pipe(Effect.provide(layerTestDatabase)),
  );
});
