// @effect-diagnostics nodeBuiltinImport:off -- Use disposable files and the real PostgreSQL and age executables.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeReadline from "node:readline";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as Database from "../src/selfHosted/Database.ts";
import {
  lastSingleTeamMigration,
  lateMigration,
  migrateBeforeTeams,
  migrateThrough,
} from "../src/selfHosted/testDatabase.ts";
import { pendingMigrationHashes, verifyBackupMembers } from "./ws-connect-backup.ts";

const backupScript = NodeURL.fileURLToPath(new URL("./ws-connect-backup.sh", import.meta.url));
const relayCli = NodeURL.fileURLToPath(new URL("../src/selfHosted/main.ts", import.meta.url));

function makeKey(path: string) {
  const key = NodeCrypto.generateKeyPairSync("ed25519");
  NodeFS.writeFileSync(path, key.privateKey.export({ format: "pem", type: "pkcs8" }), {
    mode: 0o600,
  });
  return key.publicKey.export({ format: "jwk" });
}

function makeBackupMembers(directory: string, migration = "a".repeat(64), publicConfig = "") {
  const publicKey = makeKey(NodePath.join(directory, "signing-key.pem"));
  const config = "WS_CONNECT_TEAM_HOST_ISSUER='https://relay.example.test'\n" + publicConfig;
  NodeFS.writeFileSync(NodePath.join(directory, "config.env"), config, { mode: 0o600 });
  NodeFS.writeFileSync(NodePath.join(directory, "database.pgdump"), "payload for manifest checks", {
    mode: 0o600,
  });
  const sha256 = Object.fromEntries(
    ["config.env", "database.pgdump", "signing-key.pem"].map((name) => [
      name,
      NodeCrypto.createHash("sha256")
        .update(NodeFS.readFileSync(NodePath.join(directory, name)))
        .digest("hex"),
    ]),
  );
  const signingKeyThumbprint = NodeCrypto.createHash("sha256")
    .update(`{"crv":"Ed25519","kty":"OKP","x":"${publicKey.x}"}`)
    .digest("base64url");
  const manifest = {
    formatVersion: 1,
    issuer: "https://relay.example.test",
    signingKeyThumbprint,
    latestMigrationHash: migration,
    migrationHashes: [migration],
    rowCounts: [["drizzle", "__drizzle_migrations", "1"]],
    sha256,
  };
  const manifestFile = NodePath.join(directory, "manifest.json");
  NodeFS.writeFileSync(manifestFile, JSON.stringify(manifest), { mode: 0o600 });
  return { config, manifest, manifestFile };
}

it("checks archive member digests and the signing key thumbprint offline", async () => {
  const directory = NodeFS.mkdtempSync(
    NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "ws-connect-manifest-"),
  );
  try {
    const { config, manifest, manifestFile } = makeBackupMembers(directory);
    await expect(verifyBackupMembers(directory)).resolves.toEqual(manifest);
    const versioned = { ...manifest, postgres: { serverMajor: 18, pgDumpMajor: 18 } };
    NodeFS.writeFileSync(manifestFile, JSON.stringify(versioned));
    await expect(verifyBackupMembers(directory)).resolves.toEqual(versioned);

    NodeFS.writeFileSync(
      NodePath.join(directory, "config.env"),
      config + "WS_CONNECT_PORT='9090'\n",
    );
    await expect(verifyBackupMembers(directory)).rejects.toThrow("SHA-256 mismatch for config.env");
    NodeFS.writeFileSync(NodePath.join(directory, "config.env"), config);

    NodeFS.writeFileSync(
      manifestFile,
      JSON.stringify({ ...manifest, signingKeyThumbprint: "A".repeat(43) }),
    );
    await expect(verifyBackupMembers(directory)).rejects.toThrow("Signing key thumbprint mismatch");
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

it("rejects connection URLs disguised as archived listener settings", async () => {
  const directory = NodeFS.mkdtempSync(
    NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "ws-connect-config-"),
  );
  try {
    const { config, manifest, manifestFile } = makeBackupMembers(directory);
    const disguised = config + "WS_CONNECT_HOST='postgresql://fixture@127.0.0.1/decoy'\n";
    NodeFS.writeFileSync(NodePath.join(directory, "config.env"), disguised);
    NodeFS.writeFileSync(
      manifestFile,
      JSON.stringify({
        ...manifest,
        sha256: {
          ...manifest.sha256,
          "config.env": NodeCrypto.createHash("sha256").update(disguised).digest("hex"),
        },
      }),
    );
    const result = await verifyBackupMembers(directory).then(
      () => "accepted",
      () => "rejected",
    );
    expect(result).toBe("rejected");
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

const vaultOrigins = "https://vault.example.test,https://desktop.example.test:8443";
const archivedVaultOrigins = `WS_CONNECT_VAULT_ALLOWED_ORIGINS='${vaultOrigins}'`;

it("accepts exactly the public Vault origins in archive configuration", async () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(process.cwd(), ".vault-config-"));
  try {
    const { manifest } = makeBackupMembers(directory, undefined, archivedVaultOrigins + "\n");
    await expect(verifyBackupMembers(directory)).resolves.toEqual(manifest);
    for (const unsafe of [
      "WS_CONNECT_VAULT_ALLOWED_ORIGINS='https://user:fixture@vault.example.test'\n",
      "WS_CONNECT_VAULT_ALLOWED_ORIGINS='https://vault.example.test/path'\n",
      "WS_CONNECT_VAULT_ALLOWED_ORIGINS='http://vault.example.test'\n",
      archivedVaultOrigins + "\nWS_CONNECT_DATABASE_URL='fixture-credential'\n",
    ]) {
      makeBackupMembers(directory, undefined, unsafe);
      await expect(verifyBackupMembers(directory)).rejects.toThrow();
    }
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

const firstKeyId = "00000000-0000-4000-a000-000000000001";
const secondKeyId = "00000000-0000-4000-a000-000000000002";

it.for([
  { name: "accepts an empty R1 inventory", r1: true, ids: [], accepted: true },
  {
    name: "accepts sorted distinct R1 key IDs",
    r1: true,
    ids: [firstKeyId, secondKeyId],
    accepted: true,
  },
  { name: "rejects a missing R1 inventory", r1: true },
  { name: "rejects duplicate R1 inventory IDs", r1: true, ids: [firstKeyId, firstKeyId] },
  { name: "rejects out-of-order R1 inventory IDs", r1: true, ids: [secondKeyId, firstKeyId] },
  {
    name: "rejects noncanonical R1 inventory IDs",
    r1: true,
    ids: ["00000000-0000-4000-A000-000000000001"],
  },
  { name: "rejects Vault inventory on a pre-R1 archive", r1: false, ids: [] },
])("$name", async ({ r1, ids, accepted }) => {
  const directory = NodeFS.mkdtempSync(
    NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "ws-connect-inventory-"),
  );
  try {
    const { manifest, manifestFile } = makeBackupMembers(
      directory,
      r1 ? Database.vaultMigrationHash : undefined,
    );
    const withInventory = { ...manifest, ...(ids === undefined ? {} : { vaultKeyIds: ids }) };
    NodeFS.writeFileSync(manifestFile, JSON.stringify(withInventory));
    if (accepted) {
      await expect(verifyBackupMembers(directory)).resolves.toEqual(withInventory);
    } else {
      await expect(verifyBackupMembers(directory)).rejects.toThrow("Vault key inventory");
    }
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

it.for([
  { name: "a complete ledger", archived: ["a", "b", "c", "d"], pending: [] },
  { name: "a complete out-of-order ledger", archived: ["a", "c", "b", "d"], pending: [] },
  { name: "an incomplete out-of-order ledger", archived: ["a", "c", "b"], pending: ["d"] },
  { name: "a ledger missing older migrations", archived: ["c"], pending: ["a", "b", "d"] },
  { name: "an unknown migration", archived: ["a", "x"] },
  { name: "a future migration after a complete ledger", archived: ["a", "b", "c", "d", "e"] },
  { name: "a duplicate migration", archived: ["a", "b", "b"] },
  { name: "a duplicate in place of a missing migration", archived: ["a", "b", "c", "c"] },
])("finds the pending migrations of or refuses $name", ({ archived, pending }) => {
  const plan = () => pendingMigrationHashes(archived, ["a", "b", "c", "d"]);
  if (pending === undefined) expect(plan).toThrow("unknown relay migration");
  else expect(plan()).toEqual(pending);
});

const fixtureEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^(?:PG|WS_CONNECT_)/u.test(name)),
);

function command(
  program: string,
  args: ReadonlyArray<string>,
  env = fixtureEnv,
  input?: string,
  cwd?: string,
) {
  return NodeChildProcess.spawnSync(program, args, { env, input, cwd, encoding: "utf8" });
}

function output(result: ReturnType<typeof command>, stage: string) {
  if (result.status !== 0) throw new Error(`${stage} failed (exit ${result.status}).`);
  return result.stdout.trim();
}

function hasTool(program: string) {
  return command("sh", ["-c", 'command -v "$1"', "sh", program]).status === 0;
}

it("names the dedicated quarantine owner requirement in help", () => {
  const result = command(backupScript, ["--help"]);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("owns no other database");
});

it("names the option whose value is missing before the next flag", () => {
  const result = command(backupScript, ["verify", "--identity-file", "--help"]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Missing file or directory argument for --identity-file");
});

it.for([
  { name: "a relative TMPDIR", tmpdir: "relative scratch" },
  { name: "an archive name after --", endOptions: true },
  { name: "a dash-prefixed TMPDIR", tmpdir: "-scratch", refused: true },
  { name: "a symlink temporary parent", symlink: true },
  { name: "a nonprivate temporary parent", nonprivate: true },
  { name: "a root-owned sticky temporary parent", sticky: true },
  { name: "a trailing newline in TMPDIR", control: "\n" },
  { name: "a carriage return in TMPDIR", control: "\r" },
  { name: "a C0 control in TMPDIR", control: "\u0001" },
  { name: "DEL in TMPDIR", control: "\u007f" },
  { name: "an embedded newline in the bridge parent", control: "\nchild", direct: true },
])(
  "handles $name when verifying an archive",
  ({ tmpdir, endOptions, refused, symlink, nonprivate, sticky, control, direct }, context) => {
    if (!["age", "age-keygen", "pg_restore"].every(hasTool)) {
      return context.skip("Requires age, age-keygen and pg_restore.");
    }

    const directory = NodeFS.mkdtempSync(
      NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "ws-connect-paths-"),
    );
    try {
      const scratch = NodePath.join(directory, tmpdir ?? "scratch");
      NodeFS.mkdirSync(scratch, { mode: nonprivate ? 0o755 : 0o700 });
      const alias = NodePath.join(directory, "alias");
      if (symlink) NodeFS.symlinkSync(scratch, alias);
      const stickyParent = NodeFS.realpathSync("/tmp");
      if (sticky) {
        const info = NodeFS.statSync(stickyParent);
        if (info.uid !== 0 || (info.mode & 0o7777) !== 0o1777) {
          return context.skip("Requires a root-owned sticky temporary parent.");
        }
      }
      if (direct) {
        const parent = scratch + control;
        NodeFS.mkdirSync(parent, { mode: 0o700 });
        const helper = NodeURL.fileURLToPath(new URL("./ws-connect-backup.ts", import.meta.url));
        const result = command(process.execPath, [helper, "make-work", parent]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("control characters");
        expect(NodeFS.readdirSync(parent)).toEqual([]);
        return;
      }
      makeBackupMembers(directory);
      const identity = NodePath.join(directory, "identity");
      output(command("age-keygen", ["-o", identity]), "fixture identity generation");
      const recipient = output(
        command("age-keygen", ["-y", identity]),
        "fixture recipient derivation",
      );
      const packed = NodeChildProcess.spawnSync(
        "tar",
        [
          "-czf",
          "-",
          "-C",
          directory,
          "manifest.json",
          "database.pgdump",
          "signing-key.pem",
          "config.env",
        ],
        { env: { ...fixtureEnv, COPYFILE_DISABLE: "1" } },
      );
      if (packed.status !== 0) throw new Error("Could not pack fixture members.");
      const archiveName = "-fixture.tar.gz.age";
      const archive = NodePath.join(directory, archiveName);
      const encrypted = NodeChildProcess.spawnSync("age", ["-r", recipient, "-o", archive], {
        env: fixtureEnv,
        input: packed.stdout,
      });
      if (encrypted.status !== 0) throw new Error("Could not encrypt fixture members.");

      const result = command(
        backupScript,
        ["verify", "--identity-file", identity, ...(endOptions ? ["--", archiveName] : [archive])],
        {
          ...fixtureEnv,
          TMPDIR: control
            ? scratch + control
            : symlink
              ? alias + "/"
              : sticky
                ? stickyParent
                : (tmpdir ?? scratch),
        },
        undefined,
        directory,
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        refused
          ? "TMPDIR must not start with a dash."
          : control
            ? "Paths must not contain control characters."
            : symlink || nonprivate
              ? "Use a local temporary parent"
              : "Could not list the PostgreSQL dump.",
      );
      expect(NodeFS.readdirSync(scratch)).toEqual([]);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  },
);

it.for([
  { name: "an empty recipient file", flag: "--recipient-file", contents: "" },
  { name: "a malformed recipient file", flag: "--recipient-file", contents: "invalid\n" },
  { name: "an empty passphrase file", flag: "--passphrase-file", contents: "" },
  { name: "a multi-line passphrase file", flag: "--passphrase-file", contents: "first\nsecond\n" },
  { name: "an oversized passphrase file", flag: "--passphrase-file", contents: "x".repeat(513) },
  { name: "a group-writable passphrase file", flag: "--passphrase-file", mode: 0o620 },
  { name: "a world-writable passphrase file", flag: "--passphrase-file", mode: 0o602 },
])("rejects $name before connecting to PostgreSQL", ({ flag, contents, mode }, context) => {
  const tools = flag === "--recipient-file" ? ["age"] : ["age", "expect"];
  if (!tools.every(hasTool)) return context.skip(`Requires ${tools.join(" and ")}.`);

  const directory = NodeFS.mkdtempSync(
    NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "ws-connect-preflight-"),
  );
  try {
    const key = NodePath.join(directory, "key.pem");
    makeKey(key);
    const credential = NodePath.join(directory, "credential");
    NodeFS.writeFileSync(credential, contents ?? NodeCrypto.randomBytes(24).toString("hex"));
    NodeFS.chmodSync(credential, mode ?? 0o600);
    const marker = NodePath.join(directory, "psql-called");
    NodeFS.writeFileSync(NodePath.join(directory, "psql"), `#!/bin/sh\n: > "${marker}"\nexit 1\n`, {
      mode: 0o700,
    });
    NodeFS.writeFileSync(NodePath.join(directory, "pg_dump"), "#!/bin/sh\nexit 1\n", {
      mode: 0o700,
    });
    const result = command(backupScript, ["backup", flag, credential, "--output-dir", directory], {
      ...fixtureEnv,
      PATH: `${directory}${NodePath.delimiter}${fixtureEnv.PATH}`,
      TMPDIR: directory,
      WS_CONNECT_BACKUP_DATABASE_URL: "postgresql://relay_fixture@127.0.0.1/fixture",
      WS_CONNECT_TEAM_HOST_ISSUER: "https://relay.example.test",
      WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE: key,
    });
    expect(result.status).toBe(1);
    expect(NodeFS.existsSync(marker), result.stderr).toBe(false);
    expect(result.stderr).toContain(
      flag === "--recipient-file" ? "recipient file" : "passphrase file",
    );
    expect(NodeFS.readdirSync(directory).sort()).toEqual([
      "credential",
      "key.pem",
      "pg_dump",
      "psql",
    ]);
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

it.for([
  { operation: "backup", tool: "pg_dump" },
  { operation: "restore", tool: "pg_restore" },
  { operation: "backup", tool: "psql" },
  { operation: "restore", tool: "pg_restore", outdated: true },
  { operation: "restore", tool: "psql", outdated: true },
])(
  "rejects incompatible $tool before staging a $operation (outdated=$outdated)",
  ({ operation, tool, outdated }) => {
    const directory = NodeFS.mkdtempSync(
      NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "ws-connect-postgres-version-"),
    );
    try {
      const marker = NodePath.join(directory, "mktemp-called");
      const credential = NodePath.join(directory, "credential");
      const archive = NodePath.join(directory, "archive");
      NodeFS.writeFileSync(credential, "fixture credential\n", { mode: 0o600 });
      NodeFS.writeFileSync(archive, "", { mode: 0o600 });
      const key = NodePath.join(directory, "key.pem");
      makeKey(key);
      for (const program of ["psql", "pg_dump", "pg_restore"]) {
        const version = outdated
          ? program === tool
            ? "16.9"
            : "16.10"
          : program === tool
            ? "18.6"
            : "16.6";
        NodeFS.writeFileSync(
          NodePath.join(directory, program),
          `#!/bin/sh
if [ "$1" = --version ]; then
  printf '%s (PostgreSQL) %s\\n' "${program}" "${version}"
elif [ "${program}" = psql ]; then
  sql=$(cat)
  case "$sql" in
    *server_version_num*) printf '16\\n' ;;
    *) exit 1 ;;
  esac
else
  exit 1
fi
`,
          { mode: 0o700 },
        );
      }
      NodeFS.writeFileSync(
        NodePath.join(directory, "age"),
        `#!/bin/sh
if [ "$1" = --decrypt ]; then : > "${marker}"; fi
[ "$1" = --recipients-file ]
`,
        { mode: 0o700 },
      );
      NodeFS.writeFileSync(
        NodePath.join(directory, "mktemp"),
        `#!/bin/sh\n: > "${marker}"\nexit 1\n`,
        { mode: 0o700 },
      );
      const args =
        operation === "backup"
          ? ["backup", "--recipient-file", credential, "--output-dir", directory]
          : ["restore", archive, "--identity-file", credential, "--force"];
      const result = command(backupScript, args, {
        ...fixtureEnv,
        PATH: `${directory}${NodePath.delimiter}${fixtureEnv.PATH}`,
        TMPDIR: directory,
        WS_CONNECT_BACKUP_DATABASE_URL: "postgresql://relay_fixture@127.0.0.1/fixture",
        WS_CONNECT_RESTORE_DATABASE_URL: "postgresql://relay_fixture@127.0.0.1/fixture",
        WS_CONNECT_TEAM_HOST_ISSUER: "https://relay.example.test",
        WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE: key,
      });
      expect(result.status).toBe(1);
      expect(NodeFS.existsSync(marker)).toBe(false);
      if (outdated) {
        expect(result.stderr).toContain(`${tool} 16.10`);
        return;
      }
      expect(result.stderr).toContain(`${tool} major version 18`);
      expect(result.stderr).toContain("server major version 16");
      expect(result.stderr).toContain("matching");
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  },
);

it.for([
  "relative path",
  "missing parent",
  "unwritable parent",
  "Vault key directory",
  "0755 directory",
  "symlink directory",
] as const)("rejects a restore key path with a $0 before decrypting", (kind, context) => {
  if (kind === "unwritable parent" && process.getuid?.() === 0) {
    return context.skip("A privileged process can write the test directory.");
  }
  const directory = NodeFS.mkdtempSync(
    NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "ws-connect-key-path-"),
  );
  try {
    for (const name of ["archive", "identity"])
      NodeFS.writeFileSync(NodePath.join(directory, name), "");
    for (const program of ["pg_restore", "psql"]) {
      NodeFS.writeFileSync(
        NodePath.join(directory, program),
        `#!/bin/sh
if [ "$1" = --version ]; then printf '%s (PostgreSQL) 18.6\n' "${program}"; else cat >/dev/null; printf '18\n'; fi
`,
        { mode: 0o700 },
      );
    }
    const marker = NodePath.join(directory, "age-called");
    NodeFS.writeFileSync(NodePath.join(directory, "age"), `#!/bin/sh\n: > "${marker}"\nexit 1\n`, {
      mode: 0o700,
    });
    const parent = NodePath.join(directory, "key-parent");
    const validParent = NodePath.join(directory, "private-parent");
    let signerParent = parent;
    const unsafePlacement =
      kind === "Vault key directory" || kind === "0755 directory" || kind === "symlink directory";
    if (kind === "unwritable parent") NodeFS.mkdirSync(parent, { mode: 0o500 });
    if (unsafePlacement) {
      NodeFS.mkdirSync(validParent, { mode: 0o700 });
      if (kind === "symlink directory") NodeFS.symlinkSync(validParent, parent);
      else if (kind === "0755 directory") NodeFS.mkdirSync(parent, { mode: 0o755 });
      else signerParent = validParent;
      const workMarker = NodePath.join(directory, "work-called");
      NodeFS.writeFileSync(
        NodePath.join(directory, "node"),
        `#!/bin/sh
if [ "$2" = make-work ]; then : > "${workMarker}"; fi
exec "${process.execPath}" "$@"
`,
        { mode: 0o700 },
      );
    }
    const result = command(
      backupScript,
      [
        "restore",
        NodePath.join(directory, "archive"),
        "--identity-file",
        NodePath.join(directory, "identity"),
      ],
      {
        ...fixtureEnv,
        PATH: `${directory}${NodePath.delimiter}${fixtureEnv.PATH}`,
        TMPDIR: directory,
        WS_CONNECT_RESTORE_DATABASE_URL: "postgresql://relay_fixture@127.0.0.1/fixture",
        WS_CONNECT_VAULT_KEY_FILE:
          kind === "Vault key directory" ? NodePath.join(validParent, "ring.json") : undefined,
        WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE:
          kind === "relative path" ? "key.pem" : NodePath.join(signerParent, "key.pem"),
      },
    );
    expect(result.status).toBe(1);
    expect(NodeFS.existsSync(marker), result.stderr).toBe(false);
    if (unsafePlacement) {
      expect(NodeFS.existsSync(NodePath.join(directory, "work-called"))).toBe(false);
      expect(NodeFS.readdirSync(signerParent)).toEqual([]);
      expect(result.stderr).toContain("private, owned 0700 quarantine directory");
      return;
    }
    expect(result.stderr).toContain(
      kind === "relative path" ? "to an absolute path" : "directory must exist and be writable",
    );
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

it("cleans private backup staging when only the script receives SIGTERM", async (context) => {
  const directory = NodeFS.mkdtempSync(
    NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "ws-connect-signal-"),
  );
  const scratch = NodePath.join(directory, "scratch");
  const archives = NodePath.join(directory, "archives");
  NodeFS.mkdirSync(scratch, { mode: 0o700 });
  NodeFS.mkdirSync(archives, { mode: 0o700 });
  const recipient = NodePath.join(directory, "recipient");
  NodeFS.writeFileSync(recipient, "fixture recipient\n");
  for (const name of ["age", "pg_dump", "psql"]) {
    NodeFS.writeFileSync(NodePath.join(directory, name), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  }
  NodeFS.writeFileSync(
    NodePath.join(directory, "node"),
    `#!/bin/sh
if [ "$2" = make-work ]; then exec "${process.execPath}" "$@"; fi
if [ "$2" != backup ]; then exit 0; fi
printf 'fixture helper started\n'
IFS= read -r ignored
`,
    { mode: 0o700 },
  );
  const script = NodeChildProcess.spawn(
    backupScript,
    ["backup", "--recipient-file", recipient, "--output-dir", archives],
    {
      env: {
        ...fixtureEnv,
        PATH: `${directory}${NodePath.delimiter}${fixtureEnv.PATH}`,
        TMPDIR: scratch,
      },
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  const closed = new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
    script.once("error", reject);
    script.once("close", (code, signal) => resolve([code, signal]));
  });
  context.onTestFinished(async () => {
    try {
      script.stdin.end();
      await closed;
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
  const lines = NodeReadline.createInterface({ input: script.stdout });
  const started = new Promise<string>((resolve) => lines.once("line", resolve));
  expect(await Promise.race([started, closed.then(() => undefined)])).toBe(
    "fixture helper started",
  );
  for (const parent of [scratch, archives]) {
    const entries = NodeFS.readdirSync(parent);
    expect(entries).toHaveLength(1);
    expect(NodeFS.statSync(NodePath.join(parent, entries[0]!)).mode & 0o777).toBe(0o700);
  }
  expect(script.kill("SIGTERM")).toBe(true);
  expect(await closed).toEqual([143, null]);
  expect(NodeFS.readdirSync(scratch)).toEqual([]);
  expect(NodeFS.readdirSync(archives)).toEqual([]);
});

it("reports a bounded PostgreSQL stderr tail if the local fixture exits before readiness", async () => {
  const directory = NodeFS.mkdtempSync(
    NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "ws-connect-startup-diagnostic-"),
  );
  try {
    writeFixtureExecutable(
      directory,
      "postgres",
      `
process.stderr.write("old diagnostic\\n".repeat(1024));
process.stderr.write("Unix socket path is too long\\n");
process.exitCode = 1;
`,
    );
    const fixture = startPostgres(directory, directory, {
      ...fixtureEnv,
      PATH: `${directory}:${fixtureEnv.PATH}`,
    });
    try {
      const error: unknown = await fixture.ready.catch((failure: unknown) => failure);
      if (!(error instanceof Error))
        throw new Error("Expected the fixture to fail before readiness.");
      expect(error.message).toContain("Unix socket path is too long");
      expect(error.message.length).toBeLessThan(4300);
    } finally {
      await fixture.stopped;
    }
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

function startPostgres(cluster: string, directory: string, environment = fixtureEnv) {
  const server = NodeChildProcess.spawn(
    "postgres",
    [
      "-D",
      cluster,
      "-c",
      "listen_addresses=",
      "-c",
      `unix_socket_directories=${directory}`,
      "-c",
      "fsync=off",
      "-c",
      "synchronous_commit=off",
      "-c",
      "full_page_writes=off",
    ],
    { env: { ...environment, LC_ALL: "C" }, stdio: ["ignore", "ignore", "pipe"] },
  );
  const stopped = new Promise<void>((resolve) => {
    server.once("close", () => resolve());
  });
  const ready = new Promise<void>((resolve, reject) => {
    const maximumStderrLength = 4096;
    let stderrTail = "";
    server.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-maximumStderrLength);
    });
    const lines = NodeReadline.createInterface({ input: server.stderr });
    lines.on("line", (line) => {
      if (line.includes("database system is ready to accept connections")) resolve();
    });
    server.once("error", () => reject(new Error("Could not start disposable PostgreSQL.")));
    server.once("close", () => {
      const diagnostic = stderrTail.trim();
      reject(
        new Error(
          `Disposable PostgreSQL exited before readiness.${diagnostic ? `\n${diagnostic}` : ""}`,
        ),
      );
    });
  });
  return { server, ready, stopped };
}

const fixturePort = process.env.WS_CONNECT_BACKUP_TEST_POSTGRES_PORT;
const fixturePassword = process.env.WS_CONNECT_BACKUP_TEST_POSTGRES_PASSWORD;
const fixtureClusterOwner = process.env.TEAM_HOST_TEST_POSTGRES_SUPERUSER ?? "postgres";
const invalidFixture =
  (fixturePort !== undefined || fixturePassword !== undefined) &&
  (!fixturePort ||
    !/^\d+$/u.test(fixturePort) ||
    Number(fixturePort) < 1 ||
    Number(fixturePort) > 65535 ||
    !fixturePassword);
const postgresCases = (
  [
    { mode: "recipient", schema: "current" },
    { mode: "passphrase", schema: "current" },
    { mode: "recipient", schema: "pre-Teams" },
  ] as const
).map(({ mode, schema }) => {
  const required = ["age", "psql", "pg_dump", "pg_restore"];
  if (fixturePort === undefined) required.push("postgres", "initdb");
  required.push(mode === "recipient" ? "age-keygen" : "expect");
  const missing = required.filter((program) => !hasTool(program));
  const reason = invalidFixture
    ? "Set a valid loopback fixture port and a disposable PostgreSQL password."
    : missing.length > 0
      ? `Disposable WS Connect backup integration requires ${missing.join(", ")}.`
      : undefined;
  return { mode, schema, reason };
});
const unavailable = postgresCases.filter(({ reason }) => reason !== undefined);
const available = postgresCases.filter(({ reason }) => reason === undefined);
if (unavailable.length > 0) {
  it.for(unavailable)(
    "backs up, verifies and restores a disposable $schema relay database using $mode encryption",
    ({ reason }, context) => {
      if (
        invalidFixture ||
        process.env.CI !== undefined ||
        process.env.WS_CONNECT_BACKUP_REQUIRE_POSTGRES === "1"
      ) {
        throw new Error(reason);
      }
      process.stdout.write(reason + "\n");
      return context.skip(reason);
    },
  );
}

const nativeArchiveFixture = Effect.fn("RelayBackupFixture.archive")(function* ({
  mode,
  schema,
}: (typeof available)[number]) {
  const directory = yield* Effect.acquireRelease(
    Effect.sync(() =>
      NodeFS.mkdtempSync(NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "ws-connect-backup-")),
    ),
    (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
  );
  if (fixturePort === undefined) {
    const cluster = NodePath.join(directory, "cluster");
    output(
      command("initdb", [
        "-D",
        cluster,
        "--username=relay_cluster_fixture",
        "--auth=trust",
        "--encoding=UTF8",
        "--locale=C",
        "--no-sync",
      ]),
      "initdb",
    );
    const postgres = yield* Effect.acquireRelease(
      Effect.sync(() => startPostgres(cluster, directory)),
      ({ server, stopped }) =>
        Effect.promise(async () => {
          if (server.exitCode === null && server.signalCode === null) server.kill("SIGINT");
          await stopped;
        }),
    );
    yield* Effect.promise(() => postgres.ready);
    output(
      command("psql", [
        "-X",
        "-w",
        "-q",
        "-v",
        "ON_ERROR_STOP=1",
        "-h",
        directory,
        "-U",
        "relay_cluster_fixture",
        "-d",
        "postgres",
        "-c",
        "CREATE ROLE relay_fixture LOGIN CREATEDB",
      ]),
      "create fixture database owner",
    );
  }

  const host = fixturePort === undefined ? directory : "127.0.0.1";
  const port = fixturePort ?? "5432";
  const login = fixturePassword
    ? `relay_fixture:${encodeURIComponent(fixturePassword)}`
    : "relay_fixture";
  const databaseOwners = new Map<string, string>();
  const databaseUrl = (database: string, role = databaseOwners.get(database) ?? "relay_fixture") =>
    `postgresql://${role === "relay_fixture" ? login : role}@${encodeURIComponent(host)}:${port}/${database}?sslmode=disable`;
  const clusterOwner = fixturePort === undefined ? "relay_cluster_fixture" : fixtureClusterOwner;
  const sqlAs = (database: string, username: string, statement: string) =>
    output(
      command(
        "psql",
        ["-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1"],
        {
          ...fixtureEnv,
          PGHOST: host,
          PGPORT: port,
          PGUSER: username,
          PGPASSWORD: username === "relay_fixture" ? fixturePassword : undefined,
          PGDATABASE: database,
          PGSSLMODE: "disable",
          PGCONNECT_TIMEOUT: "5",
        },
        statement,
      ),
      "fixture SQL",
    );
  const sql = (database: string, statement: string) =>
    sqlAs(
      database,
      database === "postgres" ? clusterOwner : (databaseOwners.get(database) ?? "relay_fixture"),
      statement,
    );
  const createDatabase = Effect.fn("RelayBackupFixture.createDatabase")(function* (
    prefix: string,
    quarantine = true,
    dedicatedOwner = true,
  ) {
    const database = `${prefix}_relay_${NodeCrypto.randomBytes(6).toString("hex")}`;
    const owner = dedicatedOwner ? `${database}_owner` : "relay_fixture";
    if (dedicatedOwner) {
      yield* Effect.acquireRelease(
        Effect.sync(() => sql("postgres", `CREATE ROLE ${owner} LOGIN`)),
        () => Effect.sync(() => sql("postgres", `DROP ROLE ${owner}`)),
      );
    }
    yield* Effect.acquireRelease(
      Effect.sync(() => sql("postgres", `CREATE DATABASE ${database} OWNER ${owner}`)),
      () => Effect.sync(() => sql("postgres", `DROP DATABASE ${database} WITH (FORCE)`)),
    );
    databaseOwners.set(database, owner);
    if (quarantine) sql("postgres", `REVOKE CONNECT ON DATABASE ${database} FROM PUBLIC`);
    return database;
  });
  const sourceDatabase = yield* createDatabase("source", false, false);
  const restoredDatabase = yield* createDatabase("restored", false);

  const sourceKey = NodePath.join(directory, "source.pem");
  const recoveryKeys = NodePath.join(directory, "quarantine-keys");
  NodeFS.mkdirSync(recoveryKeys, { mode: 0o700 });
  const targetKey = NodePath.join(recoveryKeys, "restored.pem");
  const fixtureDirectory = (name: string) => {
    const path = NodePath.join(directory, name);
    NodeFS.mkdirSync(path, { mode: 0o700 });
    return path;
  };
  const scratch = fixtureDirectory("tmp");
  const environment = {
    PATH: fixtureEnv.PATH,
    HOME: fixtureDirectory("home"),
    XDG_CONFIG_HOME: fixtureDirectory("config"),
    XDG_RUNTIME_DIR: fixtureDirectory("run"),
    T3CODE_HOME: fixtureDirectory("data"),
    TMPDIR: scratch,
  };
  makeKey(sourceKey);
  const issuer = "https://relay.example.test";
  const sourceEnv = {
    ...environment,
    WS_CONNECT_DATABASE_URL: databaseUrl(sourceDatabase),
    WS_CONNECT_BACKUP_DATABASE_URL: databaseUrl(sourceDatabase),
    WS_CONNECT_TEAM_HOST_ISSUER: issuer,
    WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE: sourceKey,
    WS_CONNECT_PORT: "9090",
  };
  const targetEnv = {
    ...sourceEnv,
    WS_CONNECT_RESTORE_DATABASE_URL: databaseUrl(restoredDatabase),
    WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE: targetKey,
  };
  if (schema === "pre-Teams") {
    yield* migrateBeforeTeams.pipe(
      Effect.provide(
        Layer.merge(
          Database.layer(Redacted.make(sourceEnv.WS_CONNECT_DATABASE_URL)),
          NodeServices.layer,
        ),
      ),
    );
    sql(
      sourceDatabase,
      `
      INSERT INTO ws_connect_users (user_id, username, role, password_hash)
      VALUES (gen_random_uuid(), 'test-admin', 'admin', 'fixture-hash');
      INSERT INTO ws_team_host_enrollments
        (enrollment_id, environment_id, revision, current, status, initiating_account_id,
          challenge_id, challenge_issued_at, challenge_expires_at, relay_issuer,
          relay_key_thumbprint, enrollment, acceptance_digest)
      SELECT 'fixture-host', 'fixture-environment', 1, true, 'active', user_id::text,
        'fixture-challenge', 1, 301, 'https://relay.example.test', 'fixture-thumbprint',
        '{}'::jsonb, 'fixture-digest' FROM ws_connect_users;
      INSERT INTO ws_team_host_grants
        (enrollment_id, account_id, grant_id, version, enabled, profile)
      SELECT 'fixture-host', user_id::text, 'fixture-grant', 1, true, 'viewer'
      FROM ws_connect_users;
      `,
    );
  } else {
    output(command(process.execPath, [relayCli, "migrate"], sourceEnv), "migrate fixture");
    output(
      command(
        process.execPath,
        [relayCli, "bootstrap-admin", "test-admin", "--password-stdin"],
        sourceEnv,
        NodeCrypto.randomBytes(24).toString("hex") + "\n",
      ),
      "bootstrap fixture admin",
    );
  }
  const legacyTeamId =
    schema === "pre-Teams"
      ? sql(sourceDatabase, "SELECT team_id FROM ws_team_host_team")
      : undefined;
  sql(
    sourceDatabase,
    `
  INSERT INTO ws_connect_sessions (user_id, token_digest, expires_at)
  SELECT user_id, repeat('1', 64), '2100-01-01' FROM ws_connect_users
`,
  );

  let encryption: string[];
  let decryption: string[];
  if (mode === "recipient") {
    const identity = NodePath.join(directory, "age-identity");
    const recipients = NodePath.join(directory, "age-recipients");
    output(command("age-keygen", ["-o", identity]), "fixture age identity generation");
    NodeFS.writeFileSync(
      recipients,
      output(command("age-keygen", ["-y", identity]), "fixture recipient derivation") + "\n",
    );
    encryption = ["--recipient-file", recipients];
    decryption = ["--identity-file", identity];
  } else {
    const passphrase = NodePath.join(directory, "age-passphrase");
    const phrase = NodeCrypto.randomBytes(24).toString("hex") + "ç".repeat(232);
    NodeFS.writeFileSync(passphrase, phrase + "\r\n", {
      mode: 0o600,
    });
    encryption = decryption = ["--passphrase-file", passphrase];
  }

  const backups = NodePath.join(directory, "archives");
  NodeFS.mkdirSync(backups);
  const runBackup = (dir: string) =>
    output(
      command(backupScript, ["backup", ...encryption, "--output-dir", dir], sourceEnv),
      "backup",
    );
  const restore = (archive: string, env = targetEnv, ...options: string[]) =>
    command(backupScript, ["restore", archive, ...decryption, ...options], env);
  return {
    archiveDirectory: backups,
    clusterOwner,
    createDatabase,
    databaseUrl,
    decryption,
    directory,
    encryption,
    environment,
    legacyTeamId,
    restoredDatabase,
    restore,
    runBackup,
    scratch,
    sourceDatabase,
    sourceEnv,
    sourceKey,
    sql,
    sqlAs,
    targetEnv,
    targetKey,
  };
});

if (available.some(({ mode, schema }) => mode === "recipient" && schema === "current")) {
  it.live("round-trips Vault origins through the installed backup wrapper", () =>
    Effect.gen(function* () {
      const fixture = yield* nativeArchiveFixture({
        mode: "recipient",
        schema: "current",
        reason: undefined,
      });
      const archive = output(
        command(
          backupScript,
          ["backup", ...fixture.encryption, "--output-dir", fixture.archiveDirectory],
          {
            ...fixture.sourceEnv,
            WS_CONNECT_VAULT_ALLOWED_ORIGINS: vaultOrigins,
          },
        ),
        "export Vault origins through the backup wrapper",
      );
      const extracted = NodePath.join(fixture.directory, "wrapper-members");
      NodeFS.mkdirSync(extracted, { mode: 0o700 });
      unpackFixtureArchive(archive, fixture.decryption[1]!, extracted);
      const config = NodeFS.readFileSync(NodePath.join(extracted, "config.env"), "utf8");
      expect(config).toContain(archivedVaultOrigins + "\n");
      expect(config).not.toContain("WS_CONNECT_BACKUP_DATABASE_URL");
      expect(config.includes(fixture.sourceEnv.WS_CONNECT_DATABASE_URL)).toBe(false);
      fixture.sql("postgres", `REVOKE CONNECT ON DATABASE ${fixture.restoredDatabase} FROM PUBLIC`);
      const result = fixture.restore(archive);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(archivedVaultOrigins);
      expect(result.stdout).not.toContain("WS_CONNECT_RESTORE_DATABASE_URL");
      expect(fixture.sql(fixture.restoredDatabase, "SELECT lifecycle FROM ws_vault_state")).toBe(
        "recovery",
      );
    }).pipe(Effect.scoped),
  );
}

if (available.length > 0) {
  it.live.each(available)(
    "backs up, verifies and restores a disposable $schema relay database using $mode encryption",
    ({ mode, schema }) =>
      Effect.gen(function* () {
        const fixture = yield* nativeArchiveFixture({ mode, schema, reason: undefined });
        const {
          archiveDirectory: backups,
          decryption,
          environment,
          directory,
          legacyTeamId,
          restoredDatabase,
          runBackup,
          sourceDatabase,
          sourceEnv,
          sourceKey,
          sql,
          targetEnv,
          targetKey,
        } = fixture;
        const archive =
          schema === "pre-Teams"
            ? output(
                command(
                  pinnedRelay(directory).helper,
                  ["backup", ...fixture.encryption, "--output-dir", backups],
                  {
                    ...environment,
                    WS_CONNECT_DATABASE_URL: sourceEnv.WS_CONNECT_DATABASE_URL,
                    WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE: sourceKey,
                    WS_CONNECT_TEAM_HOST_ISSUER: sourceEnv.WS_CONNECT_TEAM_HOST_ISSUER,
                    WS_CONNECT_PORT: sourceEnv.WS_CONNECT_PORT,
                  },
                ),
                "create a pre-R1 archive with the pinned helper",
              )
            : runBackup(backups);
        expect(NodeFS.lstatSync(archive).mode & 0o777).toBe(0o600);
        const verified = output(
          command(backupScript, ["verify", archive, ...decryption], environment),
          "verify",
        );
        const serverMajor = Math.floor(Number(sql("postgres", "SHOW server_version_num")) / 10_000);
        expect(verified).toContain(`Archive created from PostgreSQL ${serverMajor}.`);
        expect(verified).toContain(`with pg_dump ${serverMajor}.`);
        const restore = (env = targetEnv, ...options: string[]) =>
          fixture.restore(archive, env, ...options);

        sql("postgres", `REVOKE CONNECT ON DATABASE ${restoredDatabase} FROM PUBLIC`);
        makeKey(targetKey);
        const keyExists = restore();
        expect(keyExists.status).toBe(1);
        expect(keyExists.stderr).toContain("signing key already exists");
        expect(
          sql(restoredDatabase, "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'"),
        ).toBe("0");

        if (mode === "recipient") NodeFS.unlinkSync(targetKey);
        const result = restore(
          targetEnv,
          ...(mode === "passphrase" ? ["--force", "--purge-sessions"] : []),
        );
        expect(result.status, result.stderr).toBe(0);
        const restored = result.stdout.trim();
        expect(restored).toContain("WS_CONNECT_PORT='9090'");
        expect(restored).not.toContain("WS_CONNECT_DATABASE_URL");
        expect(NodeFS.lstatSync(targetKey).mode & 0o777).toBe(0o600);
        expect(sql(restoredDatabase, "SELECT username FROM ws_connect_users")).toBe("test-admin");
        expect(sql(restoredDatabase, "SELECT count(*) FROM ws_connect_sessions")).toBe("0");
        expect(
          sql(restoredDatabase, "SELECT lifecycle || '/' || authority_mode FROM ws_vault_state"),
        ).toBe("recovery/disabled");
        expect(
          sql(
            restoredDatabase,
            "SELECT operator_label FROM ws_vault_audit_events WHERE action = 'recovery_fence'",
          ),
        ).toBe("ws-connect-backup");
        expect(sql(sourceDatabase, "SELECT count(*) FROM ws_connect_sessions")).toBe("1");
        expect(
          sql(restoredDatabase, "SELECT action FROM ws_connect_audit_events ORDER BY action"),
        ).toBe(schema === "current" ? "account.bootstrap\nmembership.set" : "");
        if (legacyTeamId !== undefined) {
          expect(
            sql(restoredDatabase, "SELECT id FROM ws_connect_teams WHERE legacy_default"),
          ).toBe(legacyTeamId);
          expect(
            sql(restoredDatabase, "SELECT to_regclass('public.ws_team_host_team') IS NULL"),
          ).toBe("t");
          expect(sql(restoredDatabase, "SELECT team_id FROM ws_connect_team_members")).toBe(
            legacyTeamId,
          );
          expect(sql(restoredDatabase, "SELECT anchor_team_id FROM ws_team_host_enrollments")).toBe(
            legacyTeamId,
          );
          expect(sql(restoredDatabase, "SELECT team_id FROM ws_team_host_enrollment_teams")).toBe(
            legacyTeamId,
          );
          expect(sql(restoredDatabase, "SELECT count(*) FROM ws_team_host_grants")).toBe("0");
        }
        expect(NodeFS.readFileSync(targetKey).equals(NodeFS.readFileSync(sourceKey))).toBe(true);
      }),
  );
}

function fixtureExecutable(name: string) {
  return output(command("sh", ["-c", 'command -v "$1"', "sh", name]), `locate fixture ${name}`);
}

function writeFixtureExecutable(directory: string, name: string, source: string) {
  const path = NodePath.join(directory, name);
  NodeFS.writeFileSync(path, `#!${process.execPath}\n${source}\n`, { mode: 0o700 });
  return path;
}

function unpackFixtureArchive(archive: string, identity: string, directory: string) {
  const decrypted = NodeChildProcess.spawnSync(
    "age",
    ["--decrypt", "--identity", identity, "--", archive],
    {
      env: fixtureEnv,
    },
  );
  if (decrypted.status !== 0) throw new Error("Could not decrypt fixture archive.");
  const extracted = NodeChildProcess.spawnSync("tar", ["-xzf", "-", "-C", directory], {
    env: fixtureEnv,
    input: decrypted.stdout,
  });
  if (extracted.status !== 0) throw new Error("Could not extract fixture archive.");
}

function packFixtureArchive(directory: string, recipients: string, archive: string) {
  const packed = NodeChildProcess.spawnSync(
    "tar",
    [
      "-czf",
      "-",
      "-C",
      directory,
      "manifest.json",
      "database.pgdump",
      "signing-key.pem",
      "config.env",
    ],
    { env: { ...fixtureEnv, COPYFILE_DISABLE: "1" } },
  );
  if (packed.status !== 0) throw new Error("Could not pack fixture archive.");
  const encrypted = NodeChildProcess.spawnSync(
    "age",
    ["--recipients-file", recipients, "-o", archive],
    {
      env: fixtureEnv,
      input: packed.stdout,
    },
  );
  if (encrypted.status !== 0) throw new Error("Could not encrypt fixture archive.");
}

function pinnedRelay(directory: string) {
  const checkout = NodePath.join(directory, "old-relay");
  const source = NodePath.join(checkout, "src");
  const selfHosted = NodePath.join(source, "selfHosted");
  const migrations = NodePath.join(checkout, "migrations", "postgres");
  const scripts = NodePath.join(checkout, "scripts");
  for (const path of [selfHosted, migrations, scripts]) {
    NodeFS.mkdirSync(path, { mode: 0o700, recursive: true });
  }
  const root = NodeURL.fileURLToPath(new URL("../", import.meta.url));
  NodeFS.symlinkSync(NodePath.join(root, "node_modules"), NodePath.join(checkout, "node_modules"));
  // Snapshots of infra/relay files at commit 093d194f240d319c53980b6bf07f566f57e13b06 so shallow
  // and blobless checkouts do not need git history.
  const fixtureDir = NodePath.join(root, "scripts", "__fixtures__", "pinned-093d194f24");
  for (const [relativePath, fixtureName] of [
    ["src/selfHosted/main.ts", "main.ts.txt"],
    ["src/selfHosted/Database.ts", "Database.ts.txt"],
    ["scripts/ws-connect-backup.ts", "ws-connect-backup.ts.txt"],
    ["scripts/ws-connect-backup.sh", "ws-connect-backup.sh.txt"],
  ] as const) {
    const pinned = NodeFS.readFileSync(NodePath.join(fixtureDir, fixtureName));
    NodeFS.writeFileSync(NodePath.join(checkout, relativePath), pinned, { mode: 0o700 });
  }
  for (const [from, to, include] of [
    [NodePath.join(root, "src"), source, (name: string) => name !== "selfHosted"],
    [
      NodePath.join(root, "src", "selfHosted"),
      selfHosted,
      (name: string) => !["main.ts", "Database.ts"].includes(name),
    ],
    [
      NodePath.join(root, "migrations", "postgres"),
      migrations,
      (name: string) => name < "20261202090000_ws_connect_vault",
    ],
  ] as const) {
    for (const file of NodeFS.readdirSync(from).filter(include)) {
      NodeFS.symlinkSync(NodePath.join(from, file), NodePath.join(to, file));
    }
  }
  return {
    entry: NodePath.join(selfHosted, "main.ts"),
    helper: NodePath.join(scripts, "ws-connect-backup.sh"),
  };
}

const recipientCase = available.find(
  ({ mode, schema }) => mode === "recipient" && schema === "current",
);

if (recipientCase !== undefined) {
  it.live(
    "validates the archive manifest and refuses unsafe restore targets for a current relay database",
    () =>
      Effect.gen(function* () {
        const fixture = yield* nativeArchiveFixture(recipientCase);
        const {
          archiveDirectory: backups,
          databaseUrl,
          decryption,
          directory,
          environment,
          restoredDatabase,
          runBackup,
          sourceDatabase,
          sourceEnv,
          sql,
          targetEnv,
          targetKey,
        } = fixture;
        const archive = runBackup(backups);
        const serverMajor = Math.floor(Number(sql("postgres", "SHOW server_version_num")) / 10_000);
        const restore = (env = targetEnv, ...options: string[]) =>
          fixture.restore(archive, env, ...options);

        const decrypted = NodeChildProcess.spawnSync(
          "age",
          ["--decrypt", "--identity", decryption[1]!, "--", archive],
          { env: fixtureEnv },
        );
        if (decrypted.status !== 0) throw new Error("Could not decrypt the fixture archive.");
        const manifest = NodeChildProcess.spawnSync("tar", ["-xOzf", "-", "manifest.json"], {
          env: fixtureEnv,
          input: decrypted.stdout,
          encoding: "utf8",
        });
        const archiveManifest: unknown = JSON.parse(output(manifest, "read archive manifest"));
        expect(archiveManifest).toMatchObject({
          formatVersion: 1,
          postgres: { serverMajor, pgDumpMajor: serverMajor },
          rowCounts: expect.arrayContaining([
            ["public", "ws_connect_teams", "1"],
            ["public", "ws_connect_team_members", "1"],
            ["public", "ws_connect_audit_events", "2"],
            ["public", "ws_connect_invitations", "0"],
            ["public", "ws_team_host_enrollment_teams", "0"],
            ["public", "ws_team_host_link_challenges", "0"],
            ["public", "ws_personal_host_enrollments", "0"],
          ]),
          vaultKeyIds: [],
        });

        for (const liveTarget of [
          sourceEnv.WS_CONNECT_DATABASE_URL,
          sourceEnv.WS_CONNECT_DATABASE_URL.replace("relay_fixture", "other_fixture"),
        ]) {
          const sameTarget = restore({
            ...targetEnv,
            WS_CONNECT_RESTORE_DATABASE_URL: liveTarget,
          });
          expect(sameTarget.status).toBe(1);
          expect(sameTarget.stderr).toContain("distinct from WS_CONNECT_DATABASE_URL");
        }
        const override = restore({
          ...targetEnv,
          WS_CONNECT_RESTORE_DATABASE_URL: `${targetEnv.WS_CONNECT_RESTORE_DATABASE_URL}&dbname=${sourceDatabase}`,
        });
        expect(override.status).toBe(1);
        expect(override.stderr).toContain("target override");
        const superuser = restore({
          ...targetEnv,
          WS_CONNECT_RESTORE_DATABASE_URL: databaseUrl(restoredDatabase, fixture.clusterOwner),
        });
        expect(superuser.status).toBe(1);
        expect(superuser.stderr).toContain("non-superuser maintenance owner");
        const publicAccess = restore();
        expect(publicAccess.status).toBe(1);
        expect(publicAccess.stderr).toContain("CONNECT on the quarantine database from PUBLIC");
        sql("postgres", `REVOKE CONNECT ON DATABASE ${restoredDatabase} FROM PUBLIC`);
        makeKey(targetKey);
        const originalSigner = NodeFS.readFileSync(targetKey);
        const oldHabit = command(
          backupScript,
          ["restore", archive, ...decryption, "--purge-sessions"],
          {
            ...environment,
            WS_CONNECT_DATABASE_URL: databaseUrl(restoredDatabase),
            WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE: targetKey,
          },
        );
        expect(oldHabit.status).toBe(1);
        expect(oldHabit.stderr).toBe(
          "Set WS_CONNECT_RESTORE_DATABASE_URL to an explicit PostgreSQL URL.\n" +
            "The target signing key was left untouched.\n",
        );
        expect(sql(restoredDatabase, "SELECT to_regnamespace('drizzle') IS NULL")).toBe("t");
        expect(NodeFS.readFileSync(targetKey).equals(originalSigner)).toBe(true);

        sql(
          restoredDatabase,
          `
          CREATE TABLE public.quarantine_probe (value text);
          INSERT INTO public.quarantine_probe VALUES ('retained');
        `,
        );
        const nonempty = restore(targetEnv, "--force");
        expect(nonempty.status).toBe(1);
        expect(nonempty.stderr).toContain("The quarantine database already contains objects.");
        expect(sql(restoredDatabase, "SELECT value FROM public.quarantine_probe")).toBe("retained");
        expect(sql(restoredDatabase, "SELECT to_regnamespace('drizzle') IS NULL")).toBe("t");
        expect(NodeFS.readFileSync(targetKey).equals(originalSigner)).toBe(true);
        sql(restoredDatabase, "DROP TABLE public.quarantine_probe");
        NodeFS.unlinkSync(targetKey);

        const group = `quarantine_acl_${NodeCrypto.randomBytes(6).toString("hex")}`;
        const login = `${group}_login`;
        fixture.sqlAs(
          "postgres",
          fixture.clusterOwner,
          `
          CREATE ROLE ${group} NOLOGIN;
          CREATE ROLE ${login} LOGIN;
          GRANT ${group} TO ${login};
        `,
        );
        try {
          sql("postgres", `GRANT CONNECT ON DATABASE ${restoredDatabase} TO ${group}`);
          const inherited = restore();
          expect(inherited.status).toBe(1);
          expect(inherited.stderr).toContain("effective CONNECT");
        } finally {
          sql("postgres", `REVOKE CONNECT ON DATABASE ${restoredDatabase} FROM ${group}`);
          fixture.sqlAs("postgres", fixture.clusterOwner, `DROP ROLE ${login}, ${group}`);
        }

        yield* Effect.gen(function* () {
          const connection = yield* PgClient.PgClient;
          yield* connection.withTransaction(
            Effect.sync(() => {
              const connected = restore();
              expect(connected.status).toBe(1);
              expect(connected.stderr).toContain("Another PostgreSQL connection");
            }),
          );
        }).pipe(
          Effect.provide(
            PgClient.layer({
              url: Redacted.make(targetEnv.WS_CONNECT_RESTORE_DATABASE_URL),
              applicationName: "unrelated-fixture-client",
              maxConnections: 1,
            }),
          ),
        );

        sql(
          sourceDatabase,
          `
        UPDATE drizzle.__drizzle_migrations SET hash = repeat('0', 64)
        WHERE id = (SELECT max(id) FROM drizzle.__drizzle_migrations)
      `,
        );
        const unknownBackups = NodePath.join(directory, "unknown-archives");
        NodeFS.mkdirSync(unknownBackups);
        const unknown = command(
          backupScript,
          ["restore", runBackup(unknownBackups), ...decryption],
          targetEnv,
        );
        expect(unknown.status).toBe(1);
        expect(unknown.stderr).toContain("unknown relay migration");
      }),
  );
}

const populatedArchive = Effect.fn("RelayBackupFixture.populatedArchive")(function* (
  archiveCase: NonNullable<typeof recipientCase>,
) {
  const fixture = yield* nativeArchiveFixture(archiveCase);
  const { sql, sourceDatabase } = fixture;
  sql(
    sourceDatabase,
    `
    INSERT INTO ws_vault_kek_canaries (kek_id, nonce, ciphertext)
    VALUES ('${secondKeyId}', decode(repeat('00', 12), 'hex'), decode(repeat('00', 48), 'hex')),
      ('${firstKeyId}', decode(repeat('00', 12), 'hex'), decode(repeat('00', 48), 'hex'));
    UPDATE ws_vault_state SET lifecycle = 'ready', active_kek_id = '${secondKeyId}', kek_generation = 2;
    INSERT INTO ws_vault_spaces (space_id, kind, owner_user_id)
    SELECT '00000000-0000-4000-a000-000000000033', 'private', user_id FROM ws_connect_users;
    INSERT INTO ws_vault_item_ids (item_id) VALUES ('00000000-0000-4000-a000-000000000034');
    INSERT INTO ws_vault_items (item_id, space_id, kind, version, kek_id, field_count, next_field_ordinal, wrapped_dek,
      dek_nonce, meta_nonce, meta_ciphertext, value_nonce, value_ciphertext)
    VALUES ('00000000-0000-4000-a000-000000000034', '00000000-0000-4000-a000-000000000033', 'note', 1,
      '${firstKeyId}', 1, 2, decode(repeat('00', 48), 'hex'), decode(repeat('00', 12), 'hex'),
      decode(repeat('00', 12), 'hex'), decode(repeat('00', 17), 'hex'),
      decode(repeat('00', 12), 'hex'), decode(repeat('00', 17), 'hex'));
  `,
  );
  const archive = fixture.runBackup(fixture.archiveDirectory);
  return { ...fixture, archive };
});

if (recipientCase !== undefined) {
  it.live("keeps R1 key references in the backup and gives each restore a fresh incarnation", () =>
    Effect.gen(function* () {
      const fixture = yield* populatedArchive(recipientCase);
      const { archive, decryption, directory, environment, sql, sourceDatabase } = fixture;
      const verified = output(
        command(backupScript, ["verify", archive, ...decryption], environment),
        "verify inventory",
      );
      expect(verified).toContain(`Vault key IDs: ${firstKeyId}, ${secondKeyId}.`);

      const old = pinnedRelay(directory);
      expect(
        output(
          command(old.helper, ["verify", archive, ...decryption], environment),
          "verify R1 with the old helper",
        ),
      ).toContain("Verified WS Connect backup.");
      const firstTarget = yield* fixture.createDatabase("first");
      const secondTarget = yield* fixture.createDatabase("second");
      const oldRestore = command(old.helper, ["restore", archive, ...decryption], {
        ...fixture.environment,
        WS_CONNECT_DATABASE_URL: fixture.databaseUrl(firstTarget),
        WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE: fixture.targetKey,
      });
      expect(oldRestore.status).toBe(1);
      expect(oldRestore.stderr).toContain("unknown relay migration");
      expect(sql(firstTarget, "SELECT to_regnamespace('drizzle') IS NULL")).toBe("t");

      const restoreIncarnations = [];
      for (const database of [firstTarget, secondTarget]) {
        const signer = NodePath.join(NodePath.dirname(fixture.targetKey), `${database}.pem`);
        const result = fixture.restore(archive, {
          ...fixture.targetEnv,
          WS_CONNECT_RESTORE_DATABASE_URL: fixture.databaseUrl(database),
          WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE: signer,
        });
        expect(result.status, result.stderr).toBe(0);
        restoreIncarnations.push(sql(database, "SELECT restore_incarnation FROM ws_vault_state"));
        expect(sql(database, "SELECT lifecycle || '/' || authority_mode FROM ws_vault_state")).toBe(
          "recovery/disabled",
        );
        expect(sql(database, "SELECT count(*) FROM ws_connect_sessions")).toBe("0");
        expect(sql(database, "SELECT kek_id FROM ws_vault_items")).toBe(firstKeyId);
        expect(NodeFS.readFileSync(signer).equals(NodeFS.readFileSync(fixture.sourceKey))).toBe(
          true,
        );
      }
      const originalIncarnation = sql(
        sourceDatabase,
        "SELECT restore_incarnation FROM ws_vault_state",
      );
      expect(new Set([...restoreIncarnations, originalIncarnation]).size).toBe(3);
      expect(sql(sourceDatabase, "SELECT count(*) FROM ws_connect_sessions")).toBe("1");
      expect(sql(sourceDatabase, "SELECT lifecycle FROM ws_vault_state")).toBe("ready");
    }),
  );

  it.live.each([
    {
      history: "27 out-of-order migrations",
      rows: 27,
      apply: migrateThrough(lastSingleTeamMigration, lateMigration).pipe(
        Effect.andThen(migrateThrough("20261124133716_ws_connect_display_name")),
      ),
    },
    {
      history: "29 out-of-order migrations",
      rows: 29,
      apply: migrateThrough(lastSingleTeamMigration, lateMigration).pipe(
        Effect.andThen(Database.migrate),
      ),
    },
    {
      history: "26 migrations and a gap below newer ones",
      rows: 26,
      apply: migrateThrough("20261124133716_ws_connect_display_name", lateMigration),
    },
    {
      history: "28 migrations and Vault keys",
      rows: 28,
      apply: migrateThrough("20261202090000_ws_connect_vault"),
    },
  ])("restores and upgrades an archive with $history", ({ rows, apply }) =>
    Effect.gen(function* () {
      const fixture = yield* nativeArchiveFixture(recipientCase);
      const { databaseUrl, sql } = fixture;
      const source = yield* fixture.createDatabase("history");
      const target = yield* fixture.createDatabase("upgraded");
      yield* apply.pipe(
        Effect.provide(
          Layer.merge(Database.layer(Redacted.make(databaseUrl(source))), NodeServices.layer),
        ),
      );
      const hasVault = rows >= 28;
      if (hasVault) {
        sql(
          source,
          `INSERT INTO ws_vault_kek_canaries (kek_id, nonce, ciphertext)
           VALUES ('${firstKeyId}', decode(repeat('00', 12), 'hex'), decode(repeat('00', 48), 'hex'))`,
        );
      }
      const ledger = (database: string) =>
        sql(database, "SELECT id, name, hash FROM drizzle.__drizzle_migrations ORDER BY id").split(
          "\n",
        );
      const before = ledger(source);
      expect(before).toHaveLength(rows);

      const archive = output(
        command(
          backupScript,
          ["backup", ...fixture.encryption, "--output-dir", fixture.archiveDirectory],
          { ...fixture.sourceEnv, WS_CONNECT_BACKUP_DATABASE_URL: databaseUrl(source) },
        ),
        "back up the migration history",
      );
      const result = fixture.restore(archive, {
        ...fixture.targetEnv,
        WS_CONNECT_RESTORE_DATABASE_URL: databaseUrl(target),
      });
      expect(result.status, result.stderr).toBe(0);

      const after = ledger(target);
      expect(after.slice(0, rows)).toEqual(before);
      expect(after).toHaveLength(29);
      expect(sql(target, "SELECT lifecycle FROM ws_vault_state")).toBe("recovery");
      expect(sql(target, "SELECT kek_id FROM ws_vault_kek_canaries")).toBe(
        hasVault ? firstKeyId : "",
      );
    }),
  );

  it.live.each(["counts", "key IDs", "ledger"] as const)(
    "leaves quarantine unfenced and the signer intact when the archive has tampered %s",
    (kind) =>
      Effect.gen(function* () {
        const fixture = yield* populatedArchive(recipientCase);
        const { archive, decryption, encryption, environment, directory, sql, targetKey } = fixture;
        const database = yield* fixture.createDatabase("tampered");
        const unpacked = NodePath.join(directory, "modified");
        NodeFS.mkdirSync(unpacked, { mode: 0o700 });
        unpackFixtureArchive(archive, decryption[1]!, unpacked);
        const manifestFile = NodePath.join(unpacked, "manifest.json");
        const manifest: {
          rowCounts: string[][];
          migrationHashes: string[];
          vaultKeyIds: string[];
        } = JSON.parse(NodeFS.readFileSync(manifestFile, "utf8"));
        if (kind === "counts") {
          manifest.rowCounts.find((row) => row[1] === "ws_connect_sessions")![2] = "2";
        } else if (kind === "ledger") {
          [manifest.migrationHashes[0], manifest.migrationHashes[1]] = [
            manifest.migrationHashes[1]!,
            manifest.migrationHashes[0]!,
          ];
        } else {
          manifest.vaultKeyIds = [secondKeyId];
        }
        NodeFS.writeFileSync(manifestFile, JSON.stringify(manifest), { mode: 0o600 });
        const tampered = NodePath.join(directory, "tampered.age");
        packFixtureArchive(unpacked, encryption[1]!, tampered);
        makeKey(targetKey);
        const original = NodeFS.readFileSync(targetKey);
        const result = fixture.restore(
          tampered,
          {
            ...fixture.targetEnv,
            WS_CONNECT_RESTORE_DATABASE_URL: fixture.databaseUrl(database),
          },
          "--force",
        );
        expect(result.status).toBe(1);
        expect(NodeFS.readFileSync(targetKey).equals(original)).toBe(true);
        if (kind === "ledger") {
          const verified = command(backupScript, ["verify", tampered, ...decryption], environment);
          expect(verified.status).toBe(1);
          expect(verified.stderr).toContain("ledger differs from the manifest");
          expect(result.stderr).toContain("ledger differs from the manifest");
          expect(sql(database, "SELECT to_regnamespace('drizzle') IS NULL")).toBe("t");
        } else {
          expect(result.stderr).toContain(
            kind === "counts" ? "row counts differ" : "key inventory differs",
          );
          expect(sql(database, "SELECT lifecycle FROM ws_vault_state")).toBe("ready");
          expect(sql(database, "SELECT count(*) FROM ws_vault_audit_events")).toBe("0");
          expect(sql(database, "SELECT count(*) FROM ws_connect_sessions")).toBe("1");
        }
      }),
  );

  it.live("proves the import connection before writing to a misdirected decoy", () =>
    Effect.gen(function* () {
      const fixture = yield* nativeArchiveFixture(recipientCase);
      const archive = fixture.runBackup(fixture.archiveDirectory);
      const database = yield* fixture.createDatabase("expected");
      const decoy = yield* fixture.createDatabase("decoy", false);
      const tools = NodePath.join(fixture.directory, "wrong-database-tools");
      NodeFS.mkdirSync(tools, { mode: 0o700 });
      const psql = fixtureExecutable("psql");
      NodeFS.writeFileSync(
        NodePath.join(tools, "psql"),
        `#!/bin/bash
for argument; do
  if [[ "$argument" == --file=- ]]; then export PGDATABASE="${decoy}"; fi
done
exec "${psql}" "$@"
`,
        { mode: 0o700 },
      );
      const result = fixture.restore(archive, {
        ...fixture.targetEnv,
        PATH: `${tools}:${fixture.environment.PATH}`,
        WS_CONNECT_RESTORE_DATABASE_URL: fixture.databaseUrl(database),
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("connected to a different database");
      for (const unchanged of [database, decoy]) {
        expect(fixture.sql(unchanged, "SELECT to_regnamespace('drizzle') IS NULL")).toBe("t");
      }
      expect(NodeFS.existsSync(fixture.targetKey)).toBe(false);
    }),
  );

  it.live.each(["Node connection failure", "non-empty target"] as const)(
    "refuses %s before archive decryption",
    (scenario) =>
      Effect.gen(function* () {
        const fixture = yield* nativeArchiveFixture(recipientCase);
        const archive = fixture.runBackup(fixture.archiveDirectory);
        const database = yield* fixture.createDatabase("preflight");
        const tools = NodePath.join(fixture.directory, "preflight-tools");
        NodeFS.mkdirSync(tools, { mode: 0o700 });
        const decrypted = NodePath.join(tools, "decrypted");
        writeFixtureExecutable(
          tools,
          "age",
          `
const { spawnSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(decrypted)}, "");
const result = spawnSync(${JSON.stringify(fixtureExecutable("age"))}, process.argv.slice(2), { stdio: "inherit" });
process.exitCode = result.status ?? 1;
`,
        );
        const url = new URL(fixture.databaseUrl(database));
        const connectionFailure = scenario === "Node connection failure";
        if (connectionFailure) {
          url.searchParams.set("sslmode", "prefer");
          url.searchParams.set("sslrootcert", NodePath.join(tools, "missing-ca"));
        } else {
          fixture.sql(database, "CREATE TABLE public.preflight_probe (value text)");
        }
        const result = fixture.restore(archive, {
          ...fixture.targetEnv,
          PATH: `${tools}:${fixture.environment.PATH}`,
          WS_CONNECT_RESTORE_DATABASE_URL: url.href,
        });
        expect(result.status).toBe(1);
        expect(NodeFS.existsSync(decrypted)).toBe(false);
        expect(result.stderr).toContain(
          connectionFailure
            ? "Could not read the PostgreSQL sslrootcert file."
            : "The quarantine database already contains objects.",
        );
        expect(result.stderr).toContain("The target signing key was left untouched.");
        expect(fixture.sql(database, "SELECT to_regnamespace('drizzle') IS NULL")).toBe("t");
        expect(NodeFS.existsSync(fixture.targetKey)).toBe(false);
        expect(NodeFS.readdirSync(fixture.scratch)).toEqual([]);
      }),
  );

  it.live.each(["directly", "through role membership"] as const)(
    "refuses a quarantine owner with another database %s before reading the dump",
    (ownership) =>
      Effect.gen(function* () {
        const fixture = yield* nativeArchiveFixture(recipientCase);
        const archive = fixture.runBackup(fixture.archiveDirectory);
        const dedicated = ownership !== "directly";
        const database = yield* fixture.createDatabase("shared", true, dedicated);
        const url = fixture.databaseUrl(database);
        if (dedicated) {
          const { role } = Database.parseDatabaseConnection(url);
          fixture.sql("postgres", `GRANT relay_fixture TO ${role}`);
        }
        const tools = NodePath.join(fixture.directory, "ownership-tools");
        NodeFS.mkdirSync(tools, { mode: 0o700 });
        const opened = NodePath.join(tools, "dump-reader-invoked");
        writeFixtureExecutable(
          tools,
          "pg_restore",
          `
const { spawnSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] !== "--version") {
  writeFileSync(${JSON.stringify(opened)}, "");
  process.exit(1);
}
const result = spawnSync(${JSON.stringify(fixtureExecutable("pg_restore"))}, args, { stdio: "inherit" });
process.exitCode = result.status ?? 1;
`,
        );
        const result = fixture.restore(archive, {
          ...fixture.targetEnv,
          PATH: `${tools}:${fixture.environment.PATH}`,
          WS_CONNECT_RESTORE_DATABASE_URL: url,
        });
        expect(result.status).toBe(1);
        expect(NodeFS.existsSync(opened)).toBe(false);
        expect(result.stderr).toContain("Use a quarantine login that owns no other database.");
        expect(result.stderr).toContain("The target signing key was left untouched.");
        expect(fixture.sql(database, "SELECT to_regnamespace('drizzle') IS NULL")).toBe("t");
        expect(
          fixture.sql(fixture.sourceDatabase, "SELECT count(*) FROM ws_connect_sessions"),
        ).toBe("1");
        expect(NodeFS.existsSync(fixture.targetKey)).toBe(false);
      }),
  );

  it.live("keeps a guessed unrestrict key from escaping the import stream", () =>
    Effect.gen(function* () {
      const fixture = yield* nativeArchiveFixture(recipientCase);
      const archive = fixture.runBackup(fixture.archiveDirectory);
      const database = yield* fixture.createDatabase("restricted");
      const tools = NodePath.join(fixture.directory, "restricted-tools");
      NodeFS.mkdirSync(tools, { mode: 0o700 });
      const marker = NodePath.join(tools, "meta-command-ran");
      writeFixtureExecutable(
        tools,
        "pg_restore",
        `
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args.includes("--file=-") && !args.includes("--data-only")) {
  const guessed = "FixtureGuess";
  const key = args.find((argument) => argument.startsWith("--restrict-key="))?.split("=")[1] ?? guessed;
  process.stdout.write("\\\\restrict " + key + "\\n");
  process.stdout.write("CREATE TABLE public.import_probe (value integer);\\n");
  process.stdout.write("\\\\unrestrict " + guessed + "\\n");
  process.stdout.write("\\\\o " + ${JSON.stringify(marker)} + "\\n\\\\echo marker\\n");
} else {
  const result = spawnSync(${JSON.stringify(fixtureExecutable("pg_restore"))}, args, { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
}
`,
      );
      const result = fixture.restore(archive, {
        ...fixture.targetEnv,
        PATH: `${tools}:${fixture.environment.PATH}`,
        WS_CONNECT_RESTORE_DATABASE_URL: fixture.databaseUrl(database),
      });
      expect(NodeFS.existsSync(marker)).toBe(false);
      expect(fixture.sql(database, "SELECT to_regclass('public.import_probe') IS NULL")).toBe("t");
      expect(result.stderr).toContain("The PostgreSQL import failed.");
      expect(NodeFS.existsSync(fixture.targetKey)).toBe(false);
    }),
  );

  it.live("stops credentials and target selectors at the authorized child boundaries", () =>
    Effect.gen(function* () {
      const fixture = yield* nativeArchiveFixture(recipientCase);
      const tools = NodePath.join(fixture.directory, "observed-tools");
      NodeFS.mkdirSync(tools, { mode: 0o700 });
      const trace = NodePath.join(fixture.directory, "child-scope-names");
      const allowedPgNames = [
        "PGHOST",
        "PGPORT",
        "PGUSER",
        "PGDATABASE",
        "PGPASSWORD",
        "PGPASSFILE",
        "PGAPPNAME",
        "PGCLIENTENCODING",
        "PGCONNECT_TIMEOUT",
        "PGSSLMODE",
      ];
      for (const tool of ["age", "node", "pg_dump", "pg_restore", "psql", "tar", "df"]) {
        writeFixtureExecutable(
          tools,
          tool,
          `
const { spawnSync } = require("node:child_process");
const { appendFileSync } = require("node:fs");
const tool = ${JSON.stringify(tool)};
const args = process.argv.slice(2);
const action = tool === "node" ? args[1] : undefined;
const names = Object.keys(process.env);
const pgNames = names.filter((name) => name.startsWith("PG"));
const isDatabaseTool = (tool === "pg_dump" || tool === "psql") && args[0] !== "--version";
const urls = names.filter((name) => name.startsWith("WS_CONNECT_") && name.endsWith("DATABASE_URL")).sort();
const expectedUrls = action === "backup" || action === "check-postgres" && args[2] === "backup"
  ? ["WS_CONNECT_BACKUP_DATABASE_URL"]
  : action === "restore" || action === "check-quarantine" || action === "check-postgres" && args[2] === "restore"
  ? ["WS_CONNECT_DATABASE_URL", "WS_CONNECT_RESTORE_DATABASE_URL"]
  : [];
if (isDatabaseTool
  ? pgNames.some((name) => !${JSON.stringify(allowedPgNames)}.includes(name)) || process.env.PGPASSFILE !== "/dev/null"
    || process.env.PGHOST !== ${JSON.stringify(fixturePort ? "127.0.0.1" : fixture.directory)}
    || ![${JSON.stringify(fixture.sourceDatabase)}, ${JSON.stringify(fixture.restoredDatabase)}].includes(process.env.PGDATABASE)
  : pgNames.length > 0) process.exit(32);
if (String(urls) !== String(expectedUrls)
  || names.includes("WS_CONNECT_VAULT_KEY_BYTES") || names.includes("UNRELATED_CREDENTIAL")
  || args.some((argument) => /^postgres(?:ql)?:/u.test(argument))) process.exit(33);
appendFileSync(${JSON.stringify(trace)}, tool + (action ? " " + action : "") + "\\n");
const result = spawnSync(${JSON.stringify(tool === "node" ? process.execPath : fixtureExecutable(tool))}, args, { stdio: "inherit" });
process.exit(result.status ?? 34);
`,
        );
      }
      const poison = {
        PATH: `${tools}:${fixture.environment.PATH}`,
        PGHOST: "127.0.0.9",
        PGPORT: "1",
        PGUSER: "unrelated",
        PGDATABASE: "unrelated",
        PGSERVICE: "unrelated",
        PGPASSFILE: NodePath.join(fixture.directory, "not-a-password-file"),
        PGOPTIONS: "-c search_path=unrelated",
        WS_CONNECT_VAULT_KEY_BYTES: "unrelated",
        UNRELATED_CREDENTIAL: "unrelated",
      };
      fixture.sql("postgres", `REVOKE CONNECT ON DATABASE ${fixture.restoredDatabase} FROM PUBLIC`);
      const result = command(
        backupScript,
        ["backup", ...fixture.encryption, "--output-dir", fixture.archiveDirectory],
        { ...fixture.sourceEnv, ...poison },
      );
      const archive = output(result, "backup under poisoned ambient settings");
      expect(
        output(
          command(backupScript, ["verify", archive, ...fixture.decryption], {
            ...fixture.targetEnv,
            ...poison,
          }),
          "offline verify under poisoned ambient settings",
        ),
      ).toContain("Verified WS Connect backup.");
      const restored = fixture.restore(archive, { ...fixture.targetEnv, ...poison });
      expect(restored.status, restored.stderr).toBe(0);
      expect(NodeFS.readFileSync(trace, "utf8").split("\n")).toEqual(
        expect.arrayContaining([
          "age",
          "node backup",
          "node verify",
          "node restore",
          "pg_dump",
          "pg_restore",
          "psql",
          "tar",
          "df",
        ]),
      );
      expect(fixture.sql(fixture.sourceDatabase, "SELECT count(*) FROM ws_connect_sessions")).toBe(
        "1",
      );
    }),
  );
}

type ArchiveFixture = Effect.Success<ReturnType<typeof nativeArchiveFixture>>;

function proveBothRelaysExcluded(
  fixture: ArchiveFixture,
  oldEntry: string,
  listenerProbe: string,
  target: string,
  olderRole: string,
  currentRole: string,
) {
  for (const [entry, username] of [
    [oldEntry, olderRole],
    [relayCli, currentRole],
  ] as const) {
    const targetConnection = Database.parseDatabaseConnection(
      fixture.databaseUrl(target, username),
    );
    const direct = command(
      "psql",
      ["-X", "-w", "-qAt"],
      {
        ...fixture.environment,
        LC_ALL: "C",
        PGHOST: targetConnection.host,
        PGPORT: String(targetConnection.port),
        PGUSER: targetConnection.role,
        PGDATABASE: targetConnection.database,
        PGSSLMODE: "disable",
      },
      "SELECT 1;",
    );
    expect(direct.status).not.toBe(0);
    expect(direct.stderr).toContain("permission denied for database");
    const result = command(process.execPath, ["--import", listenerProbe, entry, "serve"], {
      ...fixture.environment,
      WS_CONNECT_DATABASE_URL: fixture.databaseUrl(target, username),
      WS_CONNECT_HOST: "127.0.0.1",
    });
    expect(result.status).toBe(1);
    expect(result.stderr + result.stdout).not.toContain("Unexpected listener attempt");
  }
}

const setupServeProbes = Effect.fn("RelayBackupFixture.serveProbes")(function* (
  fixture: ArchiveFixture,
  database: string,
) {
  const { directory, sqlAs, clusterOwner } = fixture;
  const { entry } = pinnedRelay(directory);
  const listenerProbe = NodePath.join(directory, "no-listen.mjs");
  NodeFS.writeFileSync(
    listenerProbe,
    `
    import { Server } from "node:net";
    Server.prototype.listen = function () {
      process.stderr.write("Unexpected listener attempt\\n");
      throw new Error("Unexpected listener attempt");
    };
  `,
  );

  const olderRole = `old_restore_${NodeCrypto.randomBytes(6).toString("hex")}`;
  const currentRole = `new_restore_${NodeCrypto.randomBytes(6).toString("hex")}`;
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      sqlAs(
        "postgres",
        clusterOwner,
        `CREATE ROLE ${olderRole} LOGIN; CREATE ROLE ${currentRole} LOGIN;`,
      ),
    ),
    () =>
      Effect.sync(() => sqlAs("postgres", clusterOwner, `DROP ROLE ${olderRole}, ${currentRole};`)),
  );
  return () =>
    proveBothRelaysExcluded(fixture, entry, listenerProbe, database, olderRole, currentRole);
});

function crashAtSigningKeyPublication(
  directory: string,
  signer: string,
  cut: "before" | "after" | "stop",
) {
  const preload = NodePath.join(directory, "signer-crash.mjs");
  NodeFS.writeFileSync(
    preload,
    `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const original = fs.linkSync;
    fs.linkSync = (source, target) => {
      if (${JSON.stringify(cut)} === "stop" && target === ${JSON.stringify(signer)}) {
        process.emit("SIGTERM", "SIGTERM");
        throw new Error("Stopped at signer publication.");
      }
      if (${JSON.stringify(cut)} === "before" && target === ${JSON.stringify(signer)}) {
        process.kill(process.pid, "SIGKILL");
      }
      original(source, target);
      if (${JSON.stringify(cut)} === "after" && target === ${JSON.stringify(signer)}) {
        process.kill(process.pid, "SIGKILL");
      }
    };
    syncBuiltinESMExports();
  `,
  );
  NodeFS.writeFileSync(
    NodePath.join(directory, "node"),
    `#!/bin/bash
if [[ "$2" == restore ]]; then exec "${process.execPath}" --import "${preload}" "$@"; fi
exec "${process.execPath}" "$@"
`,
    { mode: 0o700 },
  );
}

function installRestoreStopGate(
  directory: string,
  phase: "import" | "ledger verification" | "fence",
) {
  const marker = NodePath.join(directory, "reached-cut");
  const waitingCode = `
const { writeFileSync } = require("node:fs");
const { MessageChannel } = require("node:worker_threads");
const { port1 } = new MessageChannel();
port1.on("message", () => {});
writeFileSync(${JSON.stringify(marker)}, "");
`;
  if (phase === "import") {
    writeFixtureExecutable(
      directory,
      "pg_restore",
      `
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const result = spawnSync(${JSON.stringify(fixtureExecutable("pg_restore"))}, args, { stdio: "inherit" });
if (result.status !== 0 || !args.includes("--file=-") || args.includes("--data-only")) {
  process.exit(result.status ?? 1);
}
${waitingCode}
`,
    );
  } else if (phase === "ledger verification") {
    writeFixtureExecutable(
      directory,
      "psql",
      `
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const tool = ${JSON.stringify(fixtureExecutable("psql"))};
if (args.includes("--file=-")) process.execve(tool, [tool, ...args], process.env);
const result = spawnSync(tool, args, { stdio: ["inherit", "pipe", "ignore"], encoding: "utf8" });
if (result.status !== 0 || !result.stdout.startsWith("[")) {
  process.stdout.write(result.stdout ?? "");
  process.exitCode = result.status ?? 1;
} else {
  ${waitingCode}
}
`,
    );
  } else {
    const preload = NodePath.join(directory, "before-fence-audit.mjs");
    NodeFS.writeFileSync(
      preload,
      `
import { Socket } from "node:net";
import { writeFileSync } from "node:fs";
const write = Socket.prototype.write;
Socket.prototype.write = function (chunk, ...options) {
  if (Buffer.isBuffer(chunk) && chunk.includes('insert into "ws_vault_audit_events"')) {
    writeFileSync(${JSON.stringify(marker)}, "");
    return true;
  }
  return write.call(this, chunk, ...options);
};
process.once("SIGTERM", () => process.exit(143));
`,
    );
    const childLauncher = NodePath.join(directory, "maintenance-node");
    NodeFS.writeFileSync(
      childLauncher,
      `#!/bin/bash
if [[ "$2" == restore-fence ]]; then exec "${process.execPath}" --import "${preload}" "$@"; fi
exec "${process.execPath}" "$@"
`,
      { mode: 0o700 },
    );
    const bridgePreload = NodePath.join(directory, "bridge.mjs");
    NodeFS.writeFileSync(
      bridgePreload,
      `
Object.defineProperty(process, "execPath", { value: ${JSON.stringify(childLauncher)} });
`,
    );
    NodeFS.writeFileSync(
      NodePath.join(directory, "node"),
      `#!/bin/bash
if [[ "$2" == restore ]]; then exec "${process.execPath}" --import "${bridgePreload}" "$@"; fi
exec "${process.execPath}" "$@"
`,
      { mode: 0o700 },
    );
  }
  return marker;
}

if (recipientCase !== undefined) {
  it.live.each(["import", "ledger verification", "fence"] as const)(
    "stops during %s without publishing a signer or opening either relay",
    (phase) =>
      Effect.gen(function* () {
        const fixture = yield* populatedArchive(recipientCase);
        const {
          archive,
          decryption,
          directory,
          environment,
          sql,
          sourceDatabase,
          scratch,
          targetKey,
        } = fixture;
        const database = yield* fixture.createDatabase("interrupted");
        const assertExcluded = yield* setupServeProbes(fixture, database);
        const tools = NodePath.join(directory, "stop-gate-tools");
        NodeFS.mkdirSync(tools, { mode: 0o700 });
        const marker = installRestoreStopGate(tools, phase);
        yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            let reachCut!: () => void;
            const ready = new Promise<void>((resolve) => {
              reachCut = resolve;
            });
            const watcher = NodeFS.watch(tools, (_, filename) => {
              if (filename === NodePath.basename(marker)) reachCut();
            });
            const child = NodeChildProcess.spawn(
              backupScript,
              ["restore", archive, ...decryption],
              {
                env: {
                  ...fixture.targetEnv,
                  PATH: `${tools}:${environment.PATH}`,
                  WS_CONNECT_RESTORE_DATABASE_URL: fixture.databaseUrl(database),
                },
                stdio: ["ignore", "ignore", "ignore"],
              },
            );
            const closed = new Promise<number | null>((resolve, reject) => {
              child.once("error", reject);
              child.once("close", resolve);
            });
            return { child, closed, ready, watcher };
          }),
          ({ child, closed, ready }) =>
            Effect.promise(async () => {
              await Promise.race([
                ready,
                closed.then((status) => {
                  throw new Error(`The restore exited before its stop gate (${status}).`);
                }),
              ]);
              assertExcluded();
              expect(child.kill("SIGTERM")).toBe(true);
              expect(await closed).toBe(143);
            }),
          ({ child, closed, watcher }) =>
            Effect.promise(async () => {
              watcher.close();
              if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
              await closed.catch(() => {});
            }),
        );

        assertExcluded();
        if (phase === "import") {
          expect(sql(database, "SELECT to_regnamespace('drizzle') IS NULL")).toBe("t");
        } else {
          expect(sql(database, "SELECT lifecycle FROM ws_vault_state")).toBe("ready");
          expect(sql(database, "SELECT count(*) FROM ws_vault_audit_events")).toBe("0");
          expect(sql(database, "SELECT count(*) FROM ws_connect_sessions")).toBe("1");
        }
        expect(sql(sourceDatabase, "SELECT lifecycle FROM ws_vault_state")).toBe("ready");
        expect(NodeFS.existsSync(targetKey)).toBe(false);
        expect(NodeFS.readdirSync(scratch)).toEqual([]);
        expect(NodeFS.readdirSync(NodePath.dirname(targetKey))).toEqual([]);
      }),
  );

  it.live.each(["before", "after", "stop"] as const)(
    "handles the %s cut at signer publication with the database already fenced",
    (cut) =>
      Effect.gen(function* () {
        const fixture = yield* populatedArchive(recipientCase);
        const { directory, scratch, sql, targetKey } = fixture;
        const database = yield* fixture.createDatabase("keycut");
        const assertExcluded = yield* setupServeProbes(fixture, database);
        const tools = NodePath.join(directory, "signer-cut-tools");
        NodeFS.mkdirSync(tools, { mode: 0o700 });
        crashAtSigningKeyPublication(tools, targetKey, cut);
        const result = fixture.restore(fixture.archive, {
          ...fixture.targetEnv,
          PATH: `${tools}:${fixture.environment.PATH}`,
          WS_CONNECT_RESTORE_DATABASE_URL: fixture.databaseUrl(database),
        });
        expect(result.status).not.toBe(0);
        expect(sql(database, "SELECT lifecycle || '/' || authority_mode FROM ws_vault_state")).toBe(
          "recovery/disabled",
        );
        expect(sql(database, "SELECT count(*) FROM ws_connect_sessions")).toBe("0");
        expect(sql(database, "SELECT operator_label FROM ws_vault_audit_events")).toBe(
          "ws-connect-backup",
        );
        assertExcluded();
        expect(NodeFS.existsSync(targetKey)).toBe(cut === "after");
        if (cut === "after") {
          expect(
            NodeFS.readFileSync(targetKey).equals(NodeFS.readFileSync(fixture.sourceKey)),
          ).toBe(true);
        }
        expect(NodeFS.readdirSync(scratch)).toEqual([]);
        const signerDirectory = NodePath.dirname(targetKey);
        const entries = NodeFS.readdirSync(signerDirectory);
        const staging = entries.find((entry) => entry.startsWith(".vault-key-"));
        expect(entries.filter((entry) => entry !== staging)).toEqual(
          cut === "after" ? ["restored.pem"] : [],
        );
        if (cut === "stop") {
          expect(result.status).toBe(143);
          expect(result.stderr).toContain(
            "The database is fenced in recovery. Signing key publication could not be confirmed.",
          );
          expect(entries).toEqual([]);
          return;
        }
        expect(staging).toBeDefined();
        const stagedDirectory = NodePath.join(signerDirectory, staging!);
        expect(NodeFS.statSync(stagedDirectory).mode & 0o777).toBe(0o700);
        expect(NodeFS.statSync(NodePath.join(stagedDirectory, "artifact")).mode & 0o777).toBe(
          0o600,
        );
      }),
  );
}

if (recipientCase !== undefined) {
  it.live("exports row counts, Vault IDs and the dump from the same snapshot", () =>
    Effect.gen(function* () {
      const fixture = yield* nativeArchiveFixture(recipientCase);
      const { directory, encryption, environment, sql, sourceDatabase } = fixture;
      const tools = NodePath.join(directory, "snapshot-tools");
      NodeFS.mkdirSync(tools, { mode: 0o700 });
      const tool = fixtureExecutable("pg_dump");
      writeFixtureExecutable(
        tools,
        "pg_dump",
        `
const { watch, writeFileSync } = require("node:fs");
const tool = ${JSON.stringify(tool)};
const args = process.argv.slice(2);
if (!args.some((argument) => argument.startsWith("--snapshot="))) {
  process.execve(tool, [tool, ...args], process.env);
}
watch(${JSON.stringify(tools)}, (_, file) => {
  if (file === "release") process.execve(tool, [tool, ...args], process.env);
});
writeFileSync(${JSON.stringify(NodePath.join(tools, "snapshot-exported"))}, "");
`,
      );
      const archive = yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          let exported!: () => void;
          const ready = new Promise<void>((resolve) => {
            exported = resolve;
          });
          const watcher = NodeFS.watch(tools, (_, filename) => {
            if (filename === "snapshot-exported") exported();
          });
          const child = NodeChildProcess.spawn(
            backupScript,
            ["backup", ...encryption, "--output-dir", fixture.archiveDirectory],
            {
              env: { ...fixture.sourceEnv, PATH: `${tools}:${environment.PATH}` },
              stdio: ["ignore", "pipe", "ignore"],
            },
          );
          let archivePath = "";
          child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            archivePath += chunk;
          });
          const done = new Promise<string>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", (status) => {
              if (status === 0) resolve(archivePath.trim());
              else reject(new Error(`The snapshot backup exited (${status}).`));
            });
          });
          return { child, done, ready, watcher };
        }),
        ({ ready, done }) =>
          Effect.promise(async () => {
            await Promise.race([
              ready,
              done.then(() => {
                throw new Error("The backup skipped the snapshot export gate.");
              }),
            ]);
            sql(
              sourceDatabase,
              `
            INSERT INTO ws_vault_kek_canaries (kek_id, nonce, ciphertext)
            VALUES ('${firstKeyId}', decode(repeat('00', 12), 'hex'), decode(repeat('00', 48), 'hex'));
          `,
            );
            NodeFS.writeFileSync(NodePath.join(tools, "release"), "");
            return await done;
          }),
        ({ child, done, watcher }) =>
          Effect.promise(async () => {
            watcher.close();
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
            await done.catch(() => {});
          }),
      );
      expect(sql(sourceDatabase, "SELECT count(*) FROM ws_vault_kek_canaries")).toBe("1");
      expect(
        output(
          command(backupScript, ["verify", archive, ...fixture.decryption], environment),
          "verify exported snapshot",
        ),
      ).toContain("Vault key IDs: none.");
      const database = yield* fixture.createDatabase("snapshot");
      const result = fixture.restore(archive, {
        ...fixture.targetEnv,
        WS_CONNECT_RESTORE_DATABASE_URL: fixture.databaseUrl(database),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(sql(database, "SELECT count(*) FROM ws_vault_kek_canaries")).toBe("0");
    }),
  );
}
