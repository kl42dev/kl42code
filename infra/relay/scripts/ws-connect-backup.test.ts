// @effect-diagnostics nodeBuiltinImport:off -- Use disposable files and the real PostgreSQL and age executables.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as RelayDb from "../src/db.ts";
import * as Database from "../src/selfHosted/Database.ts";
import { lastSingleTeamMigration, migrateBeforeTeams } from "../src/selfHosted/testDatabase.ts";
import { verifyBackupMembers } from "./ws-connect-backup.ts";

const backupScript = NodeURL.fileURLToPath(new URL("./ws-connect-backup.sh", import.meta.url));
const backupHelper = NodeURL.fileURLToPath(new URL("./ws-connect-backup.ts", import.meta.url));
const relayCli = NodeURL.fileURLToPath(new URL("../src/selfHosted/main.ts", import.meta.url));

function makeKey(path: string) {
  const key = NodeCrypto.generateKeyPairSync("ed25519");
  NodeFS.writeFileSync(path, key.privateKey.export({ format: "pem", type: "pkcs8" }), {
    mode: 0o600,
  });
  return key.publicKey.export({ format: "jwk" });
}

function makeBackupMembers(directory: string, migration = "a".repeat(64)) {
  const publicKey = makeKey(NodePath.join(directory, "signing-key.pem"));
  const config = "WS_CONNECT_TEAM_HOST_ISSUER='https://relay.example.test'\n";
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
  const directory = NodeFS.mkdtempSync(NodePath.join("/tmp", "ws-connect-manifest-"));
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

it("names the option whose value is missing before the next flag", () => {
  const result = command(backupScript, ["verify", "--identity-file", "--help"]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Missing file or directory argument for --identity-file");
});

it.for([
  { name: "a relative TMPDIR", tmpdir: "relative scratch" },
  { name: "an archive name after --", endOptions: true },
  { name: "a dash-prefixed TMPDIR", tmpdir: "-scratch", refused: true },
])("handles $name when verifying an archive", ({ tmpdir, endOptions, refused }, context) => {
  if (!["age", "age-keygen", "pg_restore"].every(hasTool)) {
    return context.skip("Requires age, age-keygen and pg_restore.");
  }

  const directory = NodeFS.mkdtempSync(NodePath.join("/tmp", "ws-connect-paths-"));
  try {
    const scratch = NodePath.join(directory, tmpdir ?? "scratch");
    NodeFS.mkdirSync(scratch);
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
      { ...fixtureEnv, TMPDIR: tmpdir ?? scratch },
      undefined,
      directory,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(
      refused ? "TMPDIR must not start with a dash.\n" : "Could not list the PostgreSQL dump.\n",
    );
    expect(NodeFS.readdirSync(scratch)).toEqual([]);
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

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

  const directory = NodeFS.mkdtempSync(NodePath.join("/tmp", "ws-connect-preflight-"));
  try {
    const key = NodePath.join(directory, "key.pem");
    makeKey(key);
    const credential = NodePath.join(directory, "credential");
    NodeFS.writeFileSync(credential, contents ?? NodeCrypto.randomBytes(24).toString("hex"));
    NodeFS.chmodSync(credential, mode ?? 0o600);
    const marker = NodePath.join(directory, "psql-called");
    NodeFS.writeFileSync(
      NodePath.join(directory, "psql"),
      '#!/bin/sh\n: > "$PSQL_MARKER"\nexit 1\n',
      { mode: 0o700 },
    );
    NodeFS.writeFileSync(NodePath.join(directory, "pg_dump"), "#!/bin/sh\nexit 1\n", {
      mode: 0o700,
    });
    const result = command(backupScript, ["backup", flag, credential, "--output-dir", directory], {
      ...fixtureEnv,
      PATH: `${directory}${NodePath.delimiter}${fixtureEnv.PATH}`,
      TMPDIR: directory,
      PSQL_MARKER: marker,
      WS_CONNECT_DATABASE_URL: "postgresql://relay_fixture@127.0.0.1/fixture",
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
])("rejects mismatched $tool before staging a $operation", ({ operation, tool }) => {
  const directory = NodeFS.mkdtempSync(NodePath.join("/tmp", "ws-connect-postgres-version-"));
  try {
    const marker = NodePath.join(directory, "mktemp-called");
    const credential = NodePath.join(directory, "credential");
    const archive = NodePath.join(directory, "archive");
    NodeFS.writeFileSync(credential, "fixture credential\n", { mode: 0o600 });
    NodeFS.writeFileSync(archive, "", { mode: 0o600 });
    const key = NodePath.join(directory, "key.pem");
    makeKey(key);
    for (const program of ["psql", "pg_dump", "pg_restore"]) {
      const major = program === tool ? 18 : 16;
      NodeFS.writeFileSync(
        NodePath.join(directory, program),
        `#!/bin/sh
if [ "$1" = --version ]; then
  printf '%s (PostgreSQL) %s\\n' "${program}" "${major}.6"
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
      '#!/bin/sh\n[ "$1" = --recipients-file ]\n',
      { mode: 0o700 },
    );
    NodeFS.writeFileSync(
      NodePath.join(directory, "mktemp"),
      '#!/bin/sh\n: > "$FIXTURE_MKTEMP"\nexit 1\n',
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
      FIXTURE_MKTEMP: marker,
      WS_CONNECT_DATABASE_URL: "postgresql://relay_fixture@127.0.0.1/fixture",
      WS_CONNECT_TEAM_HOST_ISSUER: "https://relay.example.test",
      WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE: key,
    });
    expect(result.status).toBe(1);
    expect(NodeFS.existsSync(marker)).toBe(false);
    expect(result.stderr).toContain(`${tool} major version 18`);
    expect(result.stderr).toContain("server major version 16");
    expect(result.stderr).toContain("matching");
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

it.for([
  {
    name: "leaves the target key untouched on count mismatch before migration (force=true)",
    force: true,
    mismatch: "before",
  },
  {
    name: "leaves the target key untouched on count mismatch before migration (force=false)",
    force: false,
    mismatch: "before",
  },
  { name: "restores a pre-Teams archive after the legacy team moves", force: false, legacy: true },
  {
    name: "leaves the target key untouched if migration changes the legacy team's ID",
    force: true,
    legacy: true,
    mismatch: "team-id",
  },
  {
    name: "leaves the target key untouched if a current archive loses an audit row",
    force: true,
    mismatch: "audit-count",
  },
])("$name", ({ force, legacy, mismatch }) => {
  const directory = NodeFS.mkdtempSync(NodePath.join("/tmp", "ws-connect-restore-order-"));
  try {
    const migrations = new URL("../migrations/", import.meta.url);
    const migrationHash = (name: string) =>
      NodeCrypto.createHash("sha256")
        .update(NodeFS.readFileSync(new URL("postgres/" + name + "/migration.sql", migrations)))
        .digest("hex");
    const migration = migrationHash(
      legacy ? lastSingleTeamMigration : "20261123021556_ws_connect_audit_reads",
    );
    const { manifest, manifestFile } = makeBackupMembers(directory, migration);
    const sourceRow = legacy
      ? ["public", "ws_team_host_team", "1"]
      : ["public", "ws_connect_audit_events", "1"];
    const rowCounts = [...manifest.rowCounts, sourceRow];
    NodeFS.writeFileSync(manifestFile, JSON.stringify({ ...manifest, rowCounts }));

    // Keep the real restore helper and replace only its external database commands.
    const helper = NodePath.join(directory, "scripts", "ws-connect-backup.ts");
    const migrate = NodePath.join(directory, "src", "selfHosted", "main.ts");
    NodeFS.mkdirSync(NodePath.dirname(helper), { recursive: true });
    NodeFS.mkdirSync(NodePath.dirname(migrate), { recursive: true });
    NodeFS.copyFileSync(backupHelper, helper);
    NodeFS.symlinkSync(NodeURL.fileURLToPath(migrations), NodePath.join(directory, "migrations"));
    NodeFS.writeFileSync(
      migrate,
      'import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.FIXTURE_MIGRATED, "");\n',
    );
    const key = NodePath.join(directory, "target.pem");
    if (force) makeKey(key);
    const originalKey = force ? NodeFS.readFileSync(key) : undefined;
    NodeFS.writeFileSync(
      NodePath.join(directory, "pg_restore"),
      `#!/bin/sh
case "$1" in
  --version) printf 'pg_restore (PostgreSQL) 18.6\\n' ;;
  --list) exit 0 ;;
  --data-only)
    printf 'COPY drizzle.__drizzle_migrations (id, hash) FROM stdin;\\n1\\t%s\\n\\\\.\\n' "$FIXTURE_MIGRATION"
    ;;
  --dbname=*) : > "$FIXTURE_RESTORED" ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o700 },
    );
    NodeFS.writeFileSync(
      NodePath.join(directory, "psql"),
      `#!/bin/sh
if [ "$1" = --version ]; then
  printf 'psql (PostgreSQL) 18.6\\n'
  exit 0
fi
sql=$(cat)
case "$sql" in
  *server_version_num*) printf '18\\n'; exit 0 ;;
  *"FROM public.ws_team_host_team;"*) printf '%s\\n' "$FIXTURE_LEGACY_TEAM"; exit 0 ;;
  *"FROM public.ws_connect_teams WHERE legacy_default;"*) printf '%s\\n' "$FIXTURE_DEFAULT_TEAM"; exit 0 ;;
esac
if [ -f "$FIXTURE_MIGRATED" ]; then
  printf '%s\\n' "$FIXTURE_AFTER"
elif [ -f "$FIXTURE_RESTORED" ]; then
  printf '%s\\n' "$FIXTURE_BEFORE"
else
  printf 'f|f\\n'
fi
`,
      { mode: 0o700 },
    );
    const teamId = "00000000-0000-4000-a000-000000000010";
    const before =
      mismatch === "before" ? [["drizzle", "__drizzle_migrations", "2"], sourceRow] : rowCounts;
    const afterHashes = legacy
      ? [migration, migrationHash("20261122202431_ws_connect_teams")]
      : [migration];
    const afterRow = legacy
      ? ["public", "ws_connect_teams", "1"]
      : ["public", "ws_connect_audit_events", mismatch === "audit-count" ? "0" : "1"];
    const result = command(
      process.execPath,
      [helper, "restore", directory, NodePath.join(directory, "staged.pem"), String(force)],
      {
        ...fixtureEnv,
        PATH: `${directory}${NodePath.delimiter}${fixtureEnv.PATH}`,
        FIXTURE_MIGRATION: migration,
        FIXTURE_RESTORED: NodePath.join(directory, "restored"),
        FIXTURE_MIGRATED: NodePath.join(directory, "migrated"),
        FIXTURE_BEFORE: [[migration], ...before].map((row) => JSON.stringify(row)).join("\n"),
        FIXTURE_AFTER: [
          afterHashes,
          ["drizzle", "__drizzle_migrations", String(afterHashes.length)],
          afterRow,
        ]
          .map((row) => JSON.stringify(row))
          .join("\n"),
        FIXTURE_LEGACY_TEAM: teamId,
        FIXTURE_DEFAULT_TEAM:
          mismatch === "team-id" ? "00000000-0000-4000-a000-000000000011" : teamId,
        WS_CONNECT_DATABASE_URL: "postgresql://relay_fixture@127.0.0.1/fixture",
        WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE: key,
      },
    );
    if (mismatch === undefined) {
      expect(result.status, result.stderr).toBe(0);
      expect(
        NodeFS.readFileSync(key).equals(
          NodeFS.readFileSync(NodePath.join(directory, "signing-key.pem")),
        ),
      ).toBe(true);
      return;
    }
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      mismatch === "team-id"
        ? "The Teams migration did not preserve the legacy team."
        : "Restored table row counts differ",
    );
    if (originalKey) expect(NodeFS.readFileSync(key).equals(originalKey)).toBe(true);
    else expect(NodeFS.existsSync(key)).toBe(false);
    expect(result.stderr).toContain("The target signing key was left untouched.");
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

it.for(["relative path", "missing parent", "unwritable parent"] as const)(
  "rejects a restore key path with a $0 before decrypting",
  (kind, context) => {
    if (kind === "unwritable parent" && process.getuid?.() === 0) {
      return context.skip("A privileged process can write the test directory.");
    }
    const directory = NodeFS.mkdtempSync(NodePath.join("/tmp", "ws-connect-key-path-"));
    try {
      for (const name of ["archive", "identity"])
        NodeFS.writeFileSync(NodePath.join(directory, name), "");
      for (const name of ["pg_restore", "psql"]) {
        NodeFS.writeFileSync(NodePath.join(directory, name), "#!/bin/sh\nexit 1\n", {
          mode: 0o700,
        });
      }
      NodeFS.writeFileSync(
        NodePath.join(directory, "age"),
        '#!/bin/sh\n: > "$AGE_MARKER"\nexit 1\n',
        { mode: 0o700 },
      );
      const parent = NodePath.join(directory, "key-parent");
      if (kind === "unwritable parent") NodeFS.mkdirSync(parent, { mode: 0o500 });
      const marker = NodePath.join(directory, "age-called");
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
          AGE_MARKER: marker,
          WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE:
            kind === "relative path" ? "key.pem" : NodePath.join(parent, "key.pem"),
        },
      );
      expect(result.status).toBe(1);
      expect(NodeFS.existsSync(marker), result.stderr).toBe(false);
      expect(result.stderr).toContain(
        kind === "relative path" ? "to an absolute path" : "directory must exist and be writable",
      );
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  },
);

it("cleans private backup staging when only the script receives SIGTERM", async (context) => {
  const directory = NodeFS.mkdtempSync(NodePath.join("/tmp", "ws-connect-signal-"));
  const scratch = NodePath.join(directory, "scratch");
  const archives = NodePath.join(directory, "archives");
  NodeFS.mkdirSync(scratch);
  NodeFS.mkdirSync(archives);
  const recipient = NodePath.join(directory, "recipient");
  NodeFS.writeFileSync(recipient, "fixture recipient\n");
  for (const name of ["age", "pg_dump", "psql"]) {
    NodeFS.writeFileSync(NodePath.join(directory, name), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  }
  NodeFS.writeFileSync(
    NodePath.join(directory, "node"),
    "#!/bin/sh\nif [ \"$2\" = check-postgres ]; then exit 0; fi\nprintf 'fixture helper started\\n'\nIFS= read -r ignored\n",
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

function startPostgres(cluster: string, directory: string) {
  const server = NodeChildProcess.spawn(
    "postgres",
    ["-D", cluster, "-c", "listen_addresses=", "-c", `unix_socket_directories=${directory}`],
    { env: { ...fixtureEnv, LC_ALL: "C" }, stdio: ["ignore", "ignore", "pipe"] },
  );
  const stopped = new Promise<void>((resolve) => {
    server.once("close", () => resolve());
  });
  const ready = new Promise<void>((resolve, reject) => {
    const lines = NodeReadline.createInterface({ input: server.stderr });
    lines.on("line", (line) => {
      if (line.includes("database system is ready to accept connections")) resolve();
    });
    server.once("error", () => reject(new Error("Could not start disposable PostgreSQL.")));
    server.once("close", () => reject(new Error("Disposable PostgreSQL exited before readiness.")));
  });
  return { server, ready, stopped };
}

const fixturePort = process.env.WS_CONNECT_BACKUP_TEST_POSTGRES_PORT;
const fixturePassword = process.env.WS_CONNECT_BACKUP_TEST_POSTGRES_PASSWORD;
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

if (available.length > 0) {
  it.live.each(available)(
    "backs up, verifies and restores a disposable $schema relay database using $mode encryption",
    ({ mode, schema }) =>
      Effect.gen(function* () {
        const directory = yield* Effect.acquireRelease(
          Effect.sync(() => NodeFS.mkdtempSync(NodePath.join("/tmp", "ws-connect-backup-"))),
          (directory) =>
            Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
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
        const databaseUrl = (database: string) =>
          `postgresql://${login}@${encodeURIComponent(host)}:${port}/${database}?sslmode=disable`;
        const sql = (database: string, statement: string) =>
          output(
            command("psql", ["-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1", "-c", statement], {
              ...fixtureEnv,
              PGHOST: host,
              PGPORT: port,
              PGUSER: "relay_fixture",
              PGPASSWORD: fixturePassword,
              PGDATABASE: database,
              PGSSLMODE: "disable",
              PGCONNECT_TIMEOUT: "5",
            }),
            "fixture SQL",
          );
        const suffix = NodeCrypto.randomBytes(6).toString("hex");
        const sourceDatabase = `source_relay_${suffix}`;
        const restoredDatabase = `restored_relay_${suffix}`;
        for (const database of [sourceDatabase, restoredDatabase]) {
          yield* Effect.acquireRelease(
            Effect.sync(() => sql("postgres", `CREATE DATABASE ${database}`)),
            () => Effect.sync(() => sql("postgres", `DROP DATABASE ${database} WITH (FORCE)`)),
          );
        }

        const sourceKey = NodePath.join(directory, "source.pem");
        const targetKey = NodePath.join(directory, "restored.pem");
        makeKey(sourceKey);
        const issuer = "https://relay.example.test";
        const sourceEnv = {
          ...fixtureEnv,
          WS_CONNECT_DATABASE_URL: databaseUrl(sourceDatabase),
          WS_CONNECT_TEAM_HOST_ISSUER: issuer,
          WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE: sourceKey,
          WS_CONNECT_PORT: "9090",
        };
        const targetEnv = {
          ...sourceEnv,
          WS_CONNECT_DATABASE_URL: databaseUrl(restoredDatabase),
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
        const archive = runBackup(backups);
        expect(NodeFS.lstatSync(archive).mode & 0o777).toBe(0o600);
        const verified = output(
          command(backupScript, ["verify", archive, ...decryption]),
          "verify",
        );
        const serverMajor = Math.floor(Number(sql("postgres", "SHOW server_version_num")) / 10_000);
        expect(verified).toContain(`Archive created from PostgreSQL ${serverMajor}.`);
        expect(verified).toContain(`with pg_dump ${serverMajor}.`);
        const restore = (env = targetEnv, ...options: string[]) =>
          command(backupScript, ["restore", archive, ...decryption, ...options], env);

        if (mode === "recipient" && schema === "current") {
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
            ]),
          });

          const nonempty = restore({
            ...targetEnv,
            WS_CONNECT_DATABASE_URL: sourceEnv.WS_CONNECT_DATABASE_URL,
          });
          expect(nonempty.status).toBe(1);
          expect(nonempty.stderr).toContain("already contains tables");

          yield* Effect.gen(function* () {
            const db = yield* RelayDb.RelayDb;
            yield* db.$client.withTransaction(
              Effect.sync(() => {
                const connected = restore();
                expect(connected.status).toBe(1);
                expect(connected.stderr).toContain("relay is connected");
              }),
            );
          }).pipe(Effect.provide(Database.layer(Redacted.make(targetEnv.WS_CONNECT_DATABASE_URL))));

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
        }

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
        expect(sql(restoredDatabase, "SELECT count(*) FROM ws_connect_sessions")).toBe(
          mode === "passphrase" ? "0" : "1",
        );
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
          expect(sql(restoredDatabase, "SELECT team_id FROM ws_team_host_grants")).toBe(
            legacyTeamId,
          );
        }
        expect(NodeFS.readFileSync(targetKey).equals(NodeFS.readFileSync(sourceKey))).toBe(true);
      }),
  );
}
