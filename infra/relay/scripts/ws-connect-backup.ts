// @effect-diagnostics nodeBuiltinImport:off -- This offline CLI bridge owns Node file and child scopes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import {
  isDatabasePreflightError,
  parseDatabaseConnection,
  quarantineProofSql,
  quarantineRefusal,
  vaultMigrationHash,
  type QuarantineProof,
} from "../src/selfHosted/Database.ts";
import {
  assertVaultFileTarget,
  assertVaultStagingTarget,
  captureVaultFileTarget,
  isVaultKeyId,
  publishVaultFile,
} from "../src/selfHosted/vaultKeyFiles.ts";

const relayRoot = NodeURL.fileURLToPath(new URL("../", import.meta.url));
const issuerVariable = "WS_CONNECT_TEAM_HOST_ISSUER";
const keyVariable = "WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE";
const vaultKeyVariable = "WS_CONNECT_VAULT_KEY_FILE";
const vaultOriginsVariable = "WS_CONNECT_VAULT_ALLOWED_ORIGINS";
const backupUrlVariable = "WS_CONNECT_BACKUP_DATABASE_URL";
const restoreUrlVariable = "WS_CONNECT_RESTORE_DATABASE_URL";
const liveUrlVariable = "WS_CONNECT_DATABASE_URL";
const configVariables = [
  issuerVariable,
  "WS_CONNECT_HOST",
  "WS_CONNECT_PORT",
  "WS_CONNECT_TRUSTED_PROXY_IP",
  vaultOriginsVariable,
];
const members = ["database.pgdump", "signing-key.pem", "config.env"] as const;
const hashPattern = /^[a-f0-9]{64}$/u;
const countPattern = /^(?:0|[1-9][0-9]*)$/u;
const maxKeyBytes = 16 * 1024;
const teamsMigration = "20261122202431_ws_connect_teams";

type RowCount = readonly [schema: string, table: string, count: string];
interface DatabaseMetadata {
  readonly migrationHashes: ReadonlyArray<string>;
  readonly rowCounts: ReadonlyArray<RowCount>;
  readonly vaultKeyIds?: ReadonlyArray<string>;
}

interface LegacyTeam {
  readonly id: string;
  readonly migrationHash: string;
}

interface ArchivePostgresVersions {
  readonly serverMajor: number;
  readonly pgDumpMajor: number;
}

// @effect-diagnostics-next-line extendsNativeError:off -- The standalone CLI has no Effect dependency.
class BackupError extends Error {
  readonly reportOnStop: boolean;

  constructor(message: string, reportOnStop = false) {
    super(message);
    this.reportOnStop = reportOnStop;
  }
}

function requireBackup(condition: unknown, message: string): asserts condition {
  if (!condition) throw new BackupError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHash(value: unknown): value is string {
  return typeof value === "string" && hashPattern.test(value);
}

function isPostgresMajor(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 10;
}

function archivePostgresVersions(value: unknown): ArchivePostgresVersions | undefined {
  if (value === undefined) return undefined;
  requireBackup(
    isRecord(value) && isPostgresMajor(value.serverMajor) && isPostgresMajor(value.pgDumpMajor),
    "Invalid PostgreSQL versions in the backup manifest.",
  );
  return { serverMajor: value.serverMajor, pgDumpMajor: value.pgDumpMajor };
}

function isIssuer(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const url = URL.parse(value);
  return url !== null && url.protocol === "https:" && url.origin === value;
}

function configFile(env: NodeJS.ProcessEnv) {
  return configVariables
    .flatMap((name) => {
      const value = env[name];
      if (value === undefined) return [];
      const valid =
        name === issuerVariable
          ? isIssuer(value)
          : name === "WS_CONNECT_PORT"
            ? /^\d{1,5}$/u.test(value) && Number(value) <= 65535
            : name === "WS_CONNECT_TRUSTED_PROXY_IP"
              ? NodeNet.isIP(value) !== 0
              : name === vaultOriginsVariable
                ? value === "" ||
                  value.split(",").every((origin) => !origin.includes("'") && isIssuer(origin))
                : NodeNet.isIP(value) !== 0 || /^[\p{L}\p{N}_.-]+$/u.test(value);
      requireBackup(valid, `Invalid public relay configuration for ${name}.`);
      return [`${name}='${value}'\n`];
    })
    .join("");
}

function readSigningKey(path: string) {
  requireBackup(NodePath.isAbsolute(path), `Set ${keyVariable} to an absolute path.`);
  const fd = NodeFS.openSync(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const stat = NodeFS.fstatSync(fd);
    requireBackup(
      stat.isFile() &&
        stat.uid === process.getuid?.() &&
        (stat.mode & 0o077) === 0 &&
        stat.size > 0 &&
        stat.size <= maxKeyBytes,
      "The signing key must be an owner-only regular file of at most 16 KiB.",
    );
    const key = NodeFS.readFileSync(fd);
    requireBackup(key.length <= maxKeyBytes, "The signing key exceeds 16 KiB.");
    return key;
  } finally {
    NodeFS.closeSync(fd);
  }
}

function readPassphrase(path: string) {
  const message =
    "Supply an owner-only regular passphrase file containing one UTF-8 passphrase line of up to 512 bytes.";
  try {
    const fd = NodeFS.openSync(
      path,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
    try {
      const stat = NodeFS.fstatSync(fd);
      requireBackup(stat.isFile() && (stat.mode & 0o077) === 0 && stat.size <= 514, message);
      const buffer = Buffer.alloc(515);
      const bytes = NodeFS.readSync(fd, buffer);
      requireBackup(bytes <= 514, message);
      const passphrase = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
        .decode(buffer.subarray(0, bytes))
        .replace(/\r?\n$/u, "");
      requireBackup(
        passphrase.length > 0 &&
          Buffer.byteLength(passphrase) <= 512 &&
          ![...passphrase].some((character) => character < " " || character === "\x7f"),
        message,
      );
      return passphrase;
    } finally {
      NodeFS.closeSync(fd);
    }
  } catch {
    throw new BackupError(message);
  }
}

function thumbprint(pem: Buffer) {
  const text = pem.toString("utf8").replaceAll("\\n", "\n").trim();
  const message = "The signing key must be an Ed25519 PKCS#8 PEM.";
  requireBackup(text.startsWith("-----BEGIN PRIVATE KEY-----"), message);
  let key;
  try {
    key = NodeCrypto.createPrivateKey(text);
  } catch {
    throw new BackupError(message);
  }
  requireBackup(key.asymmetricKeyType === "ed25519", message);
  const { crv, kty, x } = NodeCrypto.createPublicKey(key).export({ format: "jwk" });
  // RFC 7638 hashes the public JWK's required members in lexicographic order.
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify({ crv, kty, x }))
    .digest("base64url");
}

async function sha256(path: string) {
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function rowKey([schema, table]: readonly [schema: string, table: string, count?: string]) {
  return JSON.stringify([schema, table]);
}

function isLegacyTeamTable([schema, table]: RowCount) {
  return schema === "public" && table === "ws_team_host_team";
}

function databaseMetadata(
  migrationHashes: unknown,
  rowCounts: unknown,
  inventory: unknown,
): DatabaseMetadata {
  requireBackup(
    Array.isArray(migrationHashes) && migrationHashes.length > 0 && migrationHashes.every(isHash),
    "The backup needs a valid, nonempty Drizzle migration ledger.",
  );
  requireBackup(
    Array.isArray(rowCounts) &&
      rowCounts.every(
        (row): row is RowCount =>
          Array.isArray(row) &&
          row.length === 3 &&
          typeof row[0] === "string" &&
          typeof row[1] === "string" &&
          typeof row[2] === "string" &&
          countPattern.test(row[2]),
      ),
    "Invalid table row counts.",
  );
  requireBackup(
    new Set(rowCounts.map(rowKey)).size === rowCounts.length,
    "Duplicate table row counts.",
  );
  if (!migrationHashes.includes(vaultMigrationHash)) {
    requireBackup(
      inventory === undefined,
      "A pre-Vault archive cannot contain a Vault key inventory.",
    );
    return { migrationHashes, rowCounts };
  }
  requireBackup(
    Array.isArray(inventory) &&
      inventory.every(
        (id, index) => isVaultKeyId(id) && (index === 0 || inventory[index - 1] < id),
      ),
    "The R1 backup needs a canonical, sorted and unique Vault key inventory.",
  );
  return { migrationHashes, rowCounts, vaultKeyIds: inventory };
}

export async function verifyBackupMembers(directory: string) {
  const manifest: unknown = JSON.parse(
    NodeFS.readFileSync(NodePath.join(directory, "manifest.json"), "utf8"),
  );
  requireBackup(
    isRecord(manifest) &&
      manifest.formatVersion === 1 &&
      isIssuer(manifest.issuer) &&
      typeof manifest.signingKeyThumbprint === "string" &&
      /^[A-Za-z0-9_-]{43}$/u.test(manifest.signingKeyThumbprint) &&
      isRecord(manifest.sha256),
    "Invalid or unsupported backup manifest.",
  );
  const metadata = databaseMetadata(
    manifest.migrationHashes,
    manifest.rowCounts,
    manifest.vaultKeyIds,
  );
  const postgres = archivePostgresVersions(manifest.postgres);
  requireBackup(
    manifest.latestMigrationHash === metadata.migrationHashes.at(-1),
    "The latest migration hash does not match the ledger.",
  );
  const checksums = manifest.sha256;
  requireBackup(
    Object.keys(checksums).length === members.length &&
      members.every((name) => isHash(checksums[name])),
    "Invalid backup member checksums.",
  );
  for (const member of members) {
    requireBackup(
      (await sha256(NodePath.join(directory, member))) === checksums[member],
      `SHA-256 mismatch for ${member}.`,
    );
  }
  requireBackup(
    thumbprint(readSigningKey(NodePath.join(directory, "signing-key.pem"))) ===
      manifest.signingKeyThumbprint,
    "Signing key thumbprint mismatch.",
  );
  const config = NodeFS.readFileSync(NodePath.join(directory, "config.env"), "utf8");
  const settings = NodeUtil.parseEnv(config);
  requireBackup(
    settings[issuerVariable] === manifest.issuer && configFile(settings) === config,
    "Invalid backup configuration or a different signing issuer.",
  );
  return {
    formatVersion: manifest.formatVersion,
    issuer: manifest.issuer,
    signingKeyThumbprint: manifest.signingKeyThumbprint,
    latestMigrationHash: manifest.latestMigrationHash,
    ...metadata,
    sha256: checksums,
    ...(postgres === undefined ? {} : { postgres }),
  };
}

async function verifyArchive(directory: string, reportVersions = false) {
  const manifest = await verifyBackupMembers(directory);
  const dump = NodePath.join(directory, "database.pgdump");
  const listing = await run("pg_restore", ["--list", dump], "Could not list the PostgreSQL dump.");
  await verifyDumpMigrations(dump, manifest.migrationHashes);

  const serverVersion = /^;[ \t]+Dumped from database version: (\d+(?:\.\d+)*)/mu.exec(
    listing,
  )?.[1];
  const dumpVersion = /^;[ \t]+Dumped by pg_dump version: (\d+(?:\.\d+)*)/mu.exec(listing)?.[1];
  const serverMajor = serverVersion
    ? Number(serverVersion.split(".")[0])
    : manifest.postgres?.serverMajor;
  if (manifest.postgres) {
    requireBackup(
      serverVersion !== undefined &&
        serverMajor === manifest.postgres.serverMajor &&
        Number(dumpVersion?.split(".")[0]) === manifest.postgres.pgDumpMajor,
      "The PostgreSQL dump versions differ from the manifest.",
    );
  }
  if (reportVersions) {
    process.stdout.write(
      serverVersion !== undefined && dumpVersion !== undefined
        ? `Archive created from PostgreSQL ${serverVersion} with pg_dump ${dumpVersion}.\n`
        : "Archive PostgreSQL version information is unavailable.\n",
    );
    if (manifest.vaultKeyIds !== undefined) {
      process.stdout.write(`Vault key IDs: ${manifest.vaultKeyIds.join(", ") || "none"}.\n`);
    }
  }
  return { manifest, dump, serverMajor };
}

const ordinaryEnvironmentNames = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TERM",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
];

function ordinaryEnvironment(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(ordinaryEnvironmentNames.map((name) => [name, process.env[name]])),
    LC_ALL: "C",
  };
}

function comparisonHost(host: string) {
  if (host.startsWith("/")) return NodePath.normalize(host);
  const authority = host.includes(":") ? `[${host}]` : host;
  const normalized = (URL.parse(`http://${authority}`)?.hostname ?? host)
    .toLowerCase()
    .replace(/\.$/u, "");
  return normalized === "localhost" || normalized === "[::1]" || normalized === "127.0.0.1"
    ? "loopback"
    : normalized;
}

function databaseTarget(operation: "backup" | "restore") {
  const variable = operation === "backup" ? backupUrlVariable : restoreUrlVariable;
  const raw = process.env[variable];
  requireBackup(raw, `Set ${variable} to an explicit PostgreSQL URL.`);
  const target = parseDatabaseConnection(raw);
  if (operation === "restore" && process.env[liveUrlVariable]) {
    const live = parseDatabaseConnection(process.env[liveUrlVariable], true);
    requireBackup(
      raw !== live.raw &&
        (target.database !== live.database ||
          target.port !== live.port ||
          comparisonHost(target.host) !== comparisonHost(live.host)),
      `The restore database must be distinct from ${liveUrlVariable}.`,
    );
  }
  return target;
}

type ConnectionTarget = ReturnType<typeof databaseTarget>;

function databaseEnvironment(target: ConnectionTarget): NodeJS.ProcessEnv {
  return {
    ...ordinaryEnvironment(),
    PGHOST: target.host,
    PGPORT: String(target.port),
    PGUSER: target.role,
    PGDATABASE: target.database,
    PGPASSWORD: target.password,
    PGPASSFILE: "/dev/null",
    PGAPPNAME: "ws-connect-backup",
    PGCLIENTENCODING: "UTF8",
    PGCONNECT_TIMEOUT: target.timeout,
    PGSSLMODE: target.sslmode,
    PGSSLROOTCERT: target.options.get("sslrootcert"),
    PGSSLCERT: target.options.get("sslcert"),
    PGSSLKEY: target.options.get("sslkey"),
  };
}

const activeChildren = new Set<NodeChildProcess.ChildProcess>();
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
let interrupted = false;

function startCommand(
  program: string,
  args: ReadonlyArray<string>,
  failure: string,
  env: NodeJS.ProcessEnv,
  preserveSuccessfulExit = false,
  diagnoseFailure?: (error: unknown) => string | undefined,
) {
  requireBackup(!interrupted, failure);
  const result = execFile(program, args, { env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  const { child } = result;
  const done = result.then(
    ({ stdout }) => {
      requireBackup(preserveSuccessfulExit || !interrupted, failure);
      return stdout.trim();
    },
    (error: unknown) => {
      throw new BackupError(diagnoseFailure?.(error) ?? failure);
    },
  );
  activeChildren.add(child);
  child.once("close", () => activeChildren.delete(child));
  // The process result reports failure if the child exits before reading stdin.
  child.stdin!.on("error", () => {});
  return { child, done };
}

function run(
  program: string,
  args: ReadonlyArray<string>,
  failure: string,
  env = ordinaryEnvironment(),
  input?: string,
) {
  const { child, done } = startCommand(program, args, failure, env);
  child.stdin!.end(input);
  return done;
}

const psqlArgs = ["-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1"];

function psql(env: NodeJS.ProcessEnv, sql: string, failure: string) {
  return run("psql", psqlArgs, failure, env, sql);
}

const minimumRestoreMinor = new Map([
  [13, 22],
  [14, 19],
  [15, 14],
  [16, 10],
  [17, 6],
]);

async function requireMatchingClient(
  tool: "psql" | "pg_dump" | "pg_restore",
  serverMajor: number,
  restoring: boolean,
) {
  const failure = `Could not determine the ${tool} major version.`;
  const version = await run(tool, ["--version"], failure);
  const match = /^[a-z_]+ \(PostgreSQL\) (\d+)(?:\.(\d+))?/u.exec(version);
  const major = Number(match?.[1]);
  requireBackup(isPostgresMajor(major), failure);
  requireBackup(
    major === serverMajor,
    `PostgreSQL server major version ${serverMajor} does not match ${tool} major version ${major}. Use PostgreSQL client tools matching the server's major version.`,
  );
  if (restoring) {
    requireBackup(
      major >= 13,
      "Restore requires PostgreSQL client tools from major version 13 or later.",
    );
    const minimum = minimumRestoreMinor.get(major) ?? 0;
    requireBackup(
      Number(match?.[2]) >= minimum,
      `Restore requires ${tool} ${major}.${minimum} or newer in the server's major version.`,
    );
  }
  return major;
}

async function checkPostgres(tool: "pg_dump" | "pg_restore", env: NodeJS.ProcessEnv) {
  const failure =
    "Could not read the PostgreSQL server major version. Check database connectivity.";
  const version = await psql(
    env,
    "SELECT pg_catalog.current_setting('server_version_num')::integer / 10000;\n",
    failure,
  );
  const serverMajor = Number(version);
  requireBackup(isPostgresMajor(serverMajor), failure);
  const restoring = tool === "pg_restore";
  const toolMajor = await requireMatchingClient(tool, serverMajor, restoring);
  await requireMatchingClient("psql", serverMajor, restoring);
  return { serverMajor, toolMajor };
}

const tables = String.raw`
  FROM pg_catalog.pg_class AS c
  JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
  WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
`;

const metadataSql = String.raw`
  SELECT COALESCE(pg_catalog.json_agg(hash ORDER BY id), '[]'::json)
    FROM drizzle.__drizzle_migrations;
  SELECT EXISTS (
    SELECT 1 FROM drizzle.__drizzle_migrations WHERE hash = '${vaultMigrationHash}'
  ) AS vault_present \gset
  \if :vault_present
    SELECT COALESCE(pg_catalog.json_agg(key_id ORDER BY key_id), '[]'::json)
    FROM (
      SELECT kek_id AS key_id FROM public.ws_vault_items
      UNION SELECT kek_id FROM public.ws_vault_kek_canaries
      UNION SELECT active_kek_id FROM public.ws_vault_state WHERE active_kek_id IS NOT NULL
    ) AS vault_inventory;
  \else
    SELECT 'null';
  \endif
  SELECT pg_catalog.format(
    'SELECT pg_catalog.json_build_array(%L, %L, count(*)::text) FROM %I.%I',
    n.nspname, c.relname, n.nspname, c.relname
  )
  ${tables} AND c.relkind IN ('r', 'p')
  ORDER BY n.nspname, c.relname
  \gexec
`;

function parseMetadata(text: string) {
  const [migrationHashes, inventory, ...rowCounts] = text
    .split("\n")
    .map((line): unknown => JSON.parse(line));
  return databaseMetadata(migrationHashes, rowCounts, inventory === null ? undefined : inventory);
}

async function dumpSnapshot(directory: string, env: NodeJS.ProcessEnv) {
  const failure =
    "Could not read the relay database snapshot. Check PostgreSQL connectivity and permissions.";
  const { child, done } = startCommand("psql", psqlArgs, failure, env);
  const lines = NodeReadline.createInterface({ input: child.stdout! });
  const snapshotPrefix = "snapshot=";
  const snapshot = new Promise<string>((resolve) => {
    lines.on("line", (line) => {
      if (line.startsWith(snapshotPrefix)) resolve(line.slice(snapshotPrefix.length));
    });
  });

  // Keep the exported snapshot open until pg_dump has written the matching database.
  child.stdin!.write(
    String.raw`
    BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
    ${metadataSql}
    SELECT pg_catalog.pg_export_snapshot() AS snapshot \gset
    \echo snapshot=:snapshot
  ` + "\n",
  );
  try {
    const id = await Promise.race([
      snapshot,
      done.then(() => {
        throw new BackupError(failure);
      }),
    ]);
    await run(
      "pg_dump",
      [
        "-Fc",
        "--no-owner",
        "--no-privileges",
        "--no-password",
        `--snapshot=${id}`,
        `--file=${NodePath.join(directory, "database.pgdump")}`,
      ],
      "pg_dump failed. Check PostgreSQL client compatibility and database permissions.",
      env,
    );
  } catch (error) {
    child.kill();
    await done.catch(() => {});
    throw error;
  }
  child.stdin!.end("ROLLBACK;\n");
  const result = await done;
  return parseMetadata(result.slice(0, result.lastIndexOf("\n")));
}

async function backup(directory: string) {
  const issuer = process.env[issuerVariable];
  requireBackup(isIssuer(issuer), `Set ${issuerVariable} to the relay's canonical HTTPS origin.`);
  const key = readSigningKey(process.env[keyVariable] ?? "");
  const signingKeyThumbprint = thumbprint(key);
  const env = databaseEnvironment(databaseTarget("backup"));
  const { serverMajor, toolMajor: pgDumpMajor } = await checkPostgres("pg_dump", env);
  NodeFS.writeFileSync(NodePath.join(directory, "signing-key.pem"), key, { mode: 0o600 });
  NodeFS.writeFileSync(NodePath.join(directory, "config.env"), configFile(process.env), {
    mode: 0o600,
  });
  const metadata = await dumpSnapshot(directory, env);
  const sha = await Promise.all(
    members.map(async (name) => [name, await sha256(NodePath.join(directory, name))]),
  );
  const manifest = {
    formatVersion: 1,
    issuer,
    signingKeyThumbprint,
    latestMigrationHash: metadata.migrationHashes.at(-1),
    ...metadata,
    sha256: Object.fromEntries(sha),
    postgres: { serverMajor, pgDumpMajor },
  };
  NodeFS.writeFileSync(
    NodePath.join(directory, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
    {
      mode: 0o600,
    },
  );
}

function readMigrationHashes() {
  const migrations = NodePath.join(relayRoot, "migrations", "postgres");
  const hashes = new Map<string, string>();
  for (const name of NodeFS.readdirSync(migrations)) {
    const sql = NodePath.join(migrations, name, "migration.sql");
    if (!NodeFS.existsSync(sql)) continue;
    const hash = NodeCrypto.createHash("sha256")
      .update(NodeFS.readFileSync(sql, "utf8"))
      .digest("hex");
    hashes.set(name, hash);
  }
  return new Map([...hashes].toSorted(([left], [right]) => left.localeCompare(right)));
}

async function verifyDumpMigrations(dump: string, expected: ReadonlyArray<string>) {
  const sql = await run(
    "pg_restore",
    ["--data-only", "--schema=drizzle", "--table=__drizzle_migrations", "--file=-", dump],
    "Could not read the migration ledger from the database dump.",
  );
  const copy =
    /^COPY drizzle\.__drizzle_migrations \(([^\n]+)\) FROM stdin;\n([\s\S]+?)^\\\.$/mu.exec(sql);
  requireBackup(copy?.[1] && copy[2], "The database dump has no Drizzle migration ledger.");
  const columns = copy[1].split(", ");
  const idColumn = columns.indexOf("id");
  const hashColumn = columns.indexOf("hash");
  const rows = copy[2]
    .trimEnd()
    .split("\n")
    .map((line) => {
      const fields = line.split("\t");
      const id = fields[idColumn];
      const hash = fields[hashColumn];
      requireBackup(
        id && /^[1-9][0-9]{0,9}$/u.test(id) && Number(id) <= 2_147_483_647 && isHash(hash),
        "Invalid migration ledger in the database dump.",
      );
      return { id: Number(id), hash };
    })
    .sort((left, right) => left.id - right.id);
  requireBackup(
    rows.every(({ id }, index) => index === 0 || rows[index - 1]!.id < id) &&
      JSON.stringify(rows.map(({ hash }) => hash)) === JSON.stringify(expected),
    "The database dump migration ledger differs from the manifest.",
  );
}

async function verifyCounts(
  env: NodeJS.ProcessEnv,
  expected: DatabaseMetadata,
  migrated: boolean,
  legacyTeam?: LegacyTeam,
) {
  const actual = parseMetadata(
    await psql(env, metadataSql, "Could not read restored table row counts."),
  );
  requireBackup(
    JSON.stringify(actual.migrationHashes) === JSON.stringify(expected.migrationHashes),
    "The restored database migration ledger differs from the expected ledger.",
  );
  requireBackup(
    JSON.stringify(actual.vaultKeyIds) === JSON.stringify(expected.vaultKeyIds),
    "The restored Vault key inventory differs from the manifest.",
  );
  const counts = new Map(actual.rowCounts.map((row) => [rowKey(row), row[2]]));
  const matchingCounts = expected.rowCounts.every((row) => {
    if (migrated && row[0] === "drizzle" && row[1] === "__drizzle_migrations") return true;
    if (legacyTeam !== undefined && isLegacyTeamTable(row)) {
      return (
        !counts.has(rowKey(row)) && counts.get(rowKey(["public", "ws_connect_teams"])) === row[2]
      );
    }
    return counts.get(rowKey(row)) === row[2];
  });
  requireBackup(
    matchingCounts && (migrated || counts.size === expected.rowCounts.length),
    "Restored table row counts differ from the manifest.",
  );
  if (legacyTeam !== undefined) {
    const failure = "The Teams migration did not preserve the legacy team.";
    requireBackup(
      actual.migrationHashes.includes(legacyTeam.migrationHash) && legacyTeam.id !== "",
      failure,
    );
    const actualId = await psql(
      env,
      "SELECT id FROM public.ws_connect_teams WHERE legacy_default;\n",
      failure,
    );
    requireBackup(actualId === legacyTeam.id, failure);
  }
}

const quarantineSql = `SELECT pg_catalog.row_to_json(proof) FROM (${quarantineProofSql}) AS proof;\n`;

function verifyQuarantine(proof: string, target: ConnectionTarget, requireEmpty = false) {
  const refusal = quarantineRefusal(JSON.parse(proof) as QuarantineProof, target, requireEmpty);
  requireBackup(!refusal, refusal ?? "");
}

function startDumpReader(dump: string) {
  const child = NodeChildProcess.spawn(
    "pg_restore",
    [
      "--no-owner",
      "--no-privileges",
      `--restrict-key=${NodeCrypto.randomBytes(24).toString("hex")}`,
      "--file=-",
      dump,
    ],
    { env: ordinaryEnvironment(), stdio: ["ignore", "pipe", "ignore"] },
  );
  activeChildren.add(child);
  const done = new Promise<void>((resolve, reject) => {
    const failure = new BackupError("Could not read the PostgreSQL dump for import.");
    child.once("error", () => reject(failure));
    child.once("close", (code) => {
      activeChildren.delete(child);
      if (code === 0 && !interrupted) resolve();
      else reject(failure);
    });
  });
  return { child, done };
}

async function importDump(dump: string, target: ConnectionTarget, env: NodeJS.ProcessEnv) {
  const failure = "The PostgreSQL import failed. Check the quarantine database and dump.";
  const { child, done } = startCommand("psql", [...psqlArgs, "--file=-"], failure, env);
  const lines = NodeReadline.createInterface({ input: child.stdout! });
  const proof = new Promise<string>((resolve) => lines.once("line", resolve));
  try {
    // The catalog proof and the import use the same connection and transaction.
    child.stdin!.write(`BEGIN;\n${quarantineSql}`);
    verifyQuarantine(
      await Promise.race([
        proof,
        done.then(() => {
          throw new BackupError(failure);
        }),
      ]),
      target,
      true,
    );
    requireBackup(!interrupted, failure);

    const reader = startDumpReader(dump);
    try {
      await Promise.all([
        NodeStreamPromises.pipeline(reader.child.stdout!, child.stdin!, { end: false }),
        reader.done,
      ]);
    } catch (error) {
      reader.child.kill();
      throw error;
    } finally {
      await reader.done.catch(() => {});
    }
    requireBackup(!interrupted, failure);
    child.stdin!.end("\nCOMMIT;\n");
    await done;
  } catch (error) {
    child.kill();
    await done.catch(() => {});
    throw error instanceof BackupError ? error : new BackupError(failure);
  } finally {
    lines.close();
  }
}

function quarantineCheckDiagnostic(error: unknown) {
  if (!isRecord(error) || typeof error.stdout !== "string") return undefined;
  try {
    const log: unknown = JSON.parse(error.stdout);
    if (isRecord(log) && log.level === "ERROR" && typeof log.message === "string") {
      return log.message;
    }
  } catch {
    return undefined;
  }
}

async function runMaintenance(
  action: "migrate" | "restore-fence" | "check-quarantine",
  target: ConnectionTarget,
) {
  const failure = {
    migrate: "Quarantine database migration failed.",
    "restore-fence": "Quarantine authority fencing failed.",
    "check-quarantine": "Could not verify the quarantine database with the relay client.",
  }[action];
  const { child, done } = startCommand(
    process.execPath,
    [
      NodePath.join(relayRoot, "src", "selfHosted", "main.ts"),
      action,
      "--quarantine-database",
      target.database,
    ],
    failure,
    { ...ordinaryEnvironment(), [liveUrlVariable]: target.raw },
    action === "restore-fence",
    action === "check-quarantine" ? quarantineCheckDiagnostic : undefined,
  );
  child.stdin!.end();
  await done;
}

async function signingKeyTarget(force: boolean) {
  const path = process.env[keyVariable] ?? "";
  requireBackup(NodePath.isAbsolute(path), `Set ${keyVariable} to an absolute path.`);
  try {
    const target = captureVaultFileTarget(path);
    assertVaultStagingTarget(target, process.env[vaultKeyVariable], undefined);
    requireBackup(
      !target.file || force,
      "The signing key already exists. Use --force to replace it.",
    );
    await requireLocalDirectory(
      target.directory,
      "Use a local filesystem for the quarantine signer.",
    );
    assertVaultFileTarget(target);
    return target;
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError(
      "Use a regular signing key in a private, owned 0700 quarantine directory, separate from the Vault keyring.",
    );
  }
}

export function pendingMigrationHashes(
  archived: ReadonlyArray<string>,
  supported: ReadonlyArray<string>,
) {
  const pending = new Set(supported);
  requireBackup(
    archived.every((hash) => pending.delete(hash)),
    "The backup contains an unknown relay migration or a duplicate ledger entry. Use matching relay code.",
  );
  return [...pending];
}

async function restore(directory: string, force: boolean) {
  const retry = "Keep the quarantine offline and retry with a fresh empty database.";
  let imported = false;
  let fenced = false;
  try {
    const target = databaseTarget("restore");
    const { manifest, dump, serverMajor: sourceMajor } = await verifyArchive(directory);
    const migrations = readMigrationHashes();
    const pendingHashes = pendingMigrationHashes(manifest.migrationHashes, [
      ...migrations.values(),
    ]);

    const env = databaseEnvironment(target);
    const { serverMajor: restoreMajor } = await checkPostgres("pg_restore", env);
    requireBackup(
      sourceMajor === undefined || sourceMajor === restoreMajor,
      "Restore to the archive's PostgreSQL server major version.",
    );
    const keyTarget = await signingKeyTarget(force);
    const signer = readSigningKey(NodePath.join(directory, "signing-key.pem"));

    await importDump(dump, target, env);
    imported = true;
    verifyQuarantine(
      await psql(env, quarantineSql, "Could not verify the imported quarantine."),
      target,
    );
    await verifyCounts(env, manifest, false);

    if (pendingHashes.length > 0) {
      const teamsMigrationHash = migrations.get(teamsMigration);
      const legacyTeam =
        teamsMigrationHash !== undefined &&
        !manifest.migrationHashes.includes(teamsMigrationHash) &&
        manifest.rowCounts.some(isLegacyTeamTable)
          ? {
              id: await psql(
                env,
                "SELECT team_id FROM public.ws_team_host_team;\n",
                "Could not read the legacy team in the restored database.",
              ),
              migrationHash: teamsMigrationHash,
            }
          : undefined;
      await runMaintenance("migrate", target);
      await verifyCounts(
        env,
        {
          ...manifest,
          migrationHashes: [...manifest.migrationHashes, ...pendingHashes],
          vaultKeyIds: manifest.vaultKeyIds ?? [],
        },
        true,
        legacyTeam,
      );
    }
    await runMaintenance("restore-fence", target);
    fenced = true;

    requireBackup(!interrupted, "Restore interrupted.");
    publishVaultFile(keyTarget, signer, force);
    process.stdout.write(
      "Restored WS Connect backup into quarantine. Keep it offline in recovery.\n",
    );
    process.stdout.write(NodeFS.readFileSync(NodePath.join(directory, "config.env"), "utf8"));
  } catch (error) {
    if (fenced) {
      throw new BackupError(
        "The database is fenced in recovery. Signing key publication could not be confirmed. Use only the verified matching signer, or retry with a fresh empty database.",
        true,
      );
    }
    const detail =
      error instanceof BackupError || isDatabasePreflightError(error)
        ? error.message
        : "Could not restore the archive.";
    throw new BackupError(
      `${detail} The target signing key was left untouched.${imported ? ` ${retry}` : ""}`,
    );
  }
}

async function requireLocalDirectory(directory: string, failure: string) {
  const listing = await run("df", ["-P", "-l", "--", directory], failure);
  requireBackup(listing.split("\n").length === 2, failure);
}

async function makePlaintextWork(parent: string) {
  const controlCharacters = /[\u0000-\u001f\u007f]/u;
  const pathError = "Paths must not contain control characters.";
  const invalid =
    "Use a local temporary parent that is nonsymlink and either owned mode 0700 or root-owned sticky mode 1777.";
  try {
    requireBackup(!controlCharacters.test(parent), pathError);
    requireBackup(NodePath.isAbsolute(parent) && !parent.split("/").includes(".."), invalid);
    const requested = NodePath.resolve(parent);
    const original = NodeFS.lstatSync(requested);
    const mode = original.mode & 0o7777;
    const user = process.getuid?.();
    requireBackup(
      original.isDirectory() &&
        ((original.uid === user && mode === 0o700) || (original.uid === 0 && mode === 0o1777)),
      invalid,
    );
    const canonical = NodeFS.realpathSync(requested);
    requireBackup(!controlCharacters.test(canonical), pathError);
    await requireLocalDirectory(canonical, invalid);
    const sameParent = () => {
      const current = NodeFS.lstatSync(canonical);
      return (
        current.isDirectory() &&
        current.ino === original.ino &&
        current.dev === original.dev &&
        current.uid === original.uid &&
        current.mode === original.mode
      );
    };
    requireBackup(sameParent(), invalid);
    const work = NodeFS.mkdtempSync(NodePath.join(canonical, "ws-connect-backup."));
    const info = NodeFS.lstatSync(work);
    requireBackup(
      info.isDirectory() &&
        (info.mode & 0o7777) === 0o700 &&
        info.uid === user &&
        sameParent() &&
        NodePath.dirname(NodeFS.realpathSync(work)) === canonical,
      "Could not verify the private temporary work directory.",
    );
    return work;
  } catch (error) {
    throw error instanceof BackupError ? error : new BackupError(invalid);
  }
}

if (import.meta.main) {
  for (const [signal, status] of [
    ["SIGHUP", 129],
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const) {
    process.on(signal, () => {
      interrupted = true;
      process.exitCode = status;
      for (const child of activeChildren) child.kill();
    });
  }
  const [action, directory, path] = process.argv.slice(2);
  try {
    requireBackup(directory, "Missing backup directory.");
    switch (action) {
      case "backup":
        await backup(directory);
        break;
      case "check-postgres":
        requireBackup(
          directory === "backup" || directory === "restore",
          "Unknown database operation.",
        );
        await checkPostgres(
          directory === "backup" ? "pg_dump" : "pg_restore",
          databaseEnvironment(databaseTarget(directory)),
        );
        break;
      case "make-work":
        process.stdout.write(await makePlaintextWork(directory));
        break;
      case "verify":
        await verifyArchive(directory, true);
        break;
      case "check-quarantine":
        await runMaintenance("check-quarantine", databaseTarget("restore"));
        break;
      case "check-signer":
        await signingKeyTarget(directory === "true");
        break;
      case "restore":
        await restore(directory, path === "true");
        break;
      case "publish":
        requireBackup(path, "Missing archive output path.");
        try {
          NodeFS.linkSync(directory, path);
        } catch {
          throw new BackupError(
            "Could not publish the encrypted archive. Check the output directory and archive name.",
          );
        }
        break;
      case "check-passphrase":
        readPassphrase(directory);
        break;
      default:
        throw new BackupError("Unknown backup helper action.");
    }
  } catch (error) {
    const message =
      error instanceof BackupError || isDatabasePreflightError(error)
        ? error.message
        : "Could not read or write the backup files.";
    if (!interrupted || (error instanceof BackupError && error.reportOnStop)) {
      process.stderr.write(message + "\n");
      if (
        action === "check-signer" ||
        action === "check-quarantine" ||
        (action === "check-postgres" && directory === "restore")
      ) {
        process.stderr.write("The target signing key was left untouched.\n");
      }
    }
    if (!interrupted) process.exitCode = 1;
  }
}
