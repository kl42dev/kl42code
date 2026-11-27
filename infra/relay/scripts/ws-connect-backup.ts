// @effect-diagnostics nodeBuiltinImport:off -- This offline CLI helper uses Node's standard library only.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const relayRoot = NodeURL.fileURLToPath(new URL("../", import.meta.url));
const issuerVariable = "WS_CONNECT_TEAM_HOST_ISSUER";
const keyVariable = "WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE";
const configVariables = [
  issuerVariable,
  "WS_CONNECT_HOST",
  "WS_CONNECT_PORT",
  "WS_CONNECT_TRUSTED_PROXY_IP",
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
class BackupError extends Error {}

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
      requireBackup(!/[\r\n']/u.test(value), `${name} must be a single value without quotes.`);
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
      stat.isFile() && (stat.mode & 0o077) === 0 && stat.size > 0 && stat.size <= maxKeyBytes,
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

function databaseMetadata(migrationHashes: unknown, rowCounts: unknown): DatabaseMetadata {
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
  return { migrationHashes, rowCounts };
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
  const { migrationHashes, rowCounts } = databaseMetadata(
    manifest.migrationHashes,
    manifest.rowCounts,
  );
  const postgres = archivePostgresVersions(manifest.postgres);
  requireBackup(
    manifest.latestMigrationHash === migrationHashes.at(-1),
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
    migrationHashes,
    rowCounts,
    sha256: checksums,
    ...(postgres === undefined ? {} : { postgres }),
  };
}

async function verifyArchive(directory: string, reportVersions = false) {
  const manifest = await verifyBackupMembers(directory);
  const listing = await run(
    "pg_restore",
    ["--list", NodePath.join(directory, "database.pgdump")],
    "Could not list the PostgreSQL dump.",
    { ...process.env, LC_ALL: "C" },
  );
  if (reportVersions) {
    const serverVersion =
      /^;[ \t]+Dumped from database version: (\d+(?:\.\d+)*)/mu.exec(listing)?.[1] ??
      manifest.postgres?.serverMajor;
    const dumpVersion =
      /^;[ \t]+Dumped by pg_dump version: (\d+(?:\.\d+)*)/mu.exec(listing)?.[1] ??
      manifest.postgres?.pgDumpMajor;
    process.stdout.write(
      serverVersion !== undefined && dumpVersion !== undefined
        ? `Archive created from PostgreSQL ${serverVersion} with pg_dump ${dumpVersion}.\n`
        : "Archive PostgreSQL version information is unavailable.\n",
    );
  }
  return manifest;
}

function databaseEnvironment() {
  const message =
    "Set WS_CONNECT_DATABASE_URL to an explicit PostgreSQL URL with a host, database and username.";
  const url = URL.parse(process.env.WS_CONNECT_DATABASE_URL ?? "");
  requireBackup(
    url &&
      (url.protocol === "postgres:" || url.protocol === "postgresql:") &&
      url.hostname &&
      url.username &&
      url.pathname.length > 1 &&
      !url.hash,
    message,
  );
  const params = Object.fromEntries(url.searchParams);
  const host = params.host ?? decodeURIComponent(url.hostname.replace(/^\[|\]$/gu, ""));
  const port = Number(params.port ?? (url.port || "5432"));
  const database = params.dbname ?? decodeURIComponent(url.pathname.slice(1));
  const user = params.user ?? decodeURIComponent(url.username);
  requireBackup(
    host &&
      !host.includes(",") &&
      user &&
      database &&
      Number.isInteger(port) &&
      port > 0 &&
      port <= 65535,
    message,
  );

  // The URL stays out of subprocess arguments. Inherited target settings could redirect libpq.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith("PG") && name !== "WS_CONNECT_DATABASE_URL",
    ),
  );
  return {
    ...env,
    PGHOST: host,
    PGPORT: String(port),
    PGUSER: user,
    PGDATABASE: database,
    PGPASSWORD: params.password ?? decodeURIComponent(url.password),
    PGPASSFILE: params.passfile ?? process.env.PGPASSFILE,
    PGAPPNAME: "ws-connect-backup",
    PGCLIENTENCODING: "UTF8",
    PGCONNECT_TIMEOUT: params.connect_timeout ?? "5",
    PGOPTIONS: params.options,
    PGSSLMODE: params.sslmode ?? "prefer",
    PGSSLROOTCERT: params.sslrootcert ?? process.env.PGSSLROOTCERT,
    PGSSLCERT: params.sslcert ?? process.env.PGSSLCERT,
    PGSSLKEY: params.sslkey ?? process.env.PGSSLKEY,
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
) {
  requireBackup(!interrupted, failure);
  const result = execFile(program, args, { env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  const { child } = result;
  const done = result.then(
    ({ stdout }) => {
      requireBackup(!interrupted, failure);
      return stdout.trim();
    },
    () => {
      throw new BackupError(failure);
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
  env = process.env,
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

async function requireMatchingClient(tool: "psql" | "pg_dump" | "pg_restore", serverMajor: number) {
  const failure = `Could not determine the ${tool} major version.`;
  const version = await run(tool, ["--version"], failure, { ...process.env, LC_ALL: "C" });
  const major = Number(/^[a-z_]+ \(PostgreSQL\) (\d+)/u.exec(version)?.[1]);
  requireBackup(isPostgresMajor(major), failure);
  requireBackup(
    major === serverMajor,
    `PostgreSQL server major version ${serverMajor} does not match ${tool} major version ${major}. Use PostgreSQL client tools matching the server's major version.`,
  );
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
  const toolMajor = await requireMatchingClient(tool, serverMajor);
  await requireMatchingClient("psql", serverMajor);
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
  SELECT pg_catalog.format(
    'SELECT pg_catalog.json_build_array(%L, %L, count(*)::text) FROM %I.%I',
    n.nspname, c.relname, n.nspname, c.relname
  )
  ${tables} AND c.relkind IN ('r', 'p')
  ORDER BY n.nspname, c.relname
  \gexec
`;

function parseMetadata(text: string) {
  const [migrationHashes, ...rowCounts] = text.split("\n").map((line): unknown => JSON.parse(line));
  return databaseMetadata(migrationHashes, rowCounts);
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
  const env = databaseEnvironment();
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
  return hashes;
}

async function verifyDumpMigrations(
  dump: string,
  expected: ReadonlyArray<string>,
  known: ReadonlySet<string>,
) {
  requireBackup(
    expected.every((hash) => known.has(hash)),
    "The backup contains an unknown relay migration. Use matching or newer relay code.",
  );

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
  const hashes = copy[2]
    .trimEnd()
    .split("\n")
    .map((line) => {
      const fields = line.split("\t");
      const id = fields[idColumn];
      const hash = fields[hashColumn];
      requireBackup(
        id && countPattern.test(id) && isHash(hash),
        "Invalid migration ledger in the database dump.",
      );
      return { id: Number(id), hash };
    })
    .sort((a, b) => a.id - b.id)
    .map(({ hash }) => hash);
  requireBackup(
    JSON.stringify(hashes) === JSON.stringify(expected),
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

function checkKeyTarget(target: string, force: boolean) {
  const file = NodeFS.lstatSync(target, { throwIfNoEntry: false });
  if (!file) return;
  requireBackup(file.isFile(), "The target signing key must be a regular file.");
  requireBackup(force, "The signing key already exists. Use --force to replace it.");
}

async function restore(directory: string, stagedKey: string, force: boolean, purge: boolean) {
  const targetKey = process.env[keyVariable] ?? "";
  const retry = "Keep the relay stopped and retry with an empty database.";
  let databaseRestored = false;
  let config: string;
  try {
    const manifest = await verifyArchive(directory);
    const dump = NodePath.join(directory, "database.pgdump");
    const migrationHashes = readMigrationHashes();
    await verifyDumpMigrations(dump, manifest.migrationHashes, new Set(migrationHashes.values()));
    requireBackup(NodePath.isAbsolute(targetKey), `Set ${keyVariable} to an absolute path.`);
    checkKeyTarget(targetKey, force);
    const env = databaseEnvironment();
    await checkPostgres("pg_restore", env);
    config = NodeFS.readFileSync(NodePath.join(directory, "config.env"), "utf8");
    NodeFS.writeFileSync(stagedKey, readSigningKey(NodePath.join(directory, "signing-key.pem")), {
      mode: 0o600,
    });

    const state = await psql(
      env,
      String.raw`
      SELECT EXISTS (
        SELECT 1 FROM pg_catalog.pg_stat_activity
        WHERE datname = pg_catalog.current_database() AND application_name = 'ws-connect'
      ), EXISTS (SELECT 1 ${tables} AND c.relkind IN ('r', 'p', 'f', 'm'));
    `,
      "Could not check the restore target database.",
    );
    requireBackup(/^[tf]\|[tf]$/u.test(state), "Could not check the restore target database.");
    requireBackup(
      !state.startsWith("t"),
      "The relay is connected to the target database. Stop it before restoring.",
    );
    requireBackup(
      !state.endsWith("t"),
      "The target database already contains tables. Restore into an empty database.",
    );
    await run(
      "pg_restore",
      [
        "--dbname=application_name=ws-connect-backup",
        "--no-password",
        "--single-transaction",
        "--exit-on-error",
        "--no-owner",
        "--no-privileges",
        dump,
      ],
      "pg_restore failed. Check the database permissions and PostgreSQL version.",
      env,
    );
    databaseRestored = true;
    await verifyCounts(env, manifest, false);
    const teamsMigrationHash = migrationHashes.get(teamsMigration);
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
    await run(
      process.execPath,
      [NodePath.join(relayRoot, "src", "selfHosted", "main.ts"), "migrate"],
      "Relay database migration failed.",
    );
    await verifyCounts(env, manifest, true, legacyTeam);
    if (purge) {
      await psql(
        env,
        "DELETE FROM public.ws_connect_sessions;",
        "Could not purge restored sessions.",
      );
    }
  } catch (error) {
    const detail = error instanceof BackupError ? error.message : "Could not restore the archive.";
    const restored = databaseRestored ? ` The database was restored. ${retry}` : "";
    throw new BackupError(`${detail} The target signing key was left untouched.${restored}`);
  }

  try {
    checkKeyTarget(targetKey, force);
    if (force) NodeFS.renameSync(stagedKey, targetKey);
    else NodeFS.linkSync(stagedKey, targetKey);
  } catch (error) {
    const detail = error instanceof BackupError ? ` ${error.message}` : "";
    throw new BackupError(
      `The database was restored and the signing key was not installed.${detail} ${retry}`,
    );
  }
  process.stdout.write("Restored WS Connect backup. Use the archived relay configuration below.\n");
  process.stdout.write(config);
}

if (import.meta.main) {
  process.on("SIGTERM", () => {
    interrupted = true;
    process.exitCode = 143;
    for (const child of activeChildren) child.kill();
  });
  const [action, directory, path, force, purge] = process.argv.slice(2);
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
          databaseEnvironment(),
        );
        break;
      case "verify":
        await verifyArchive(directory, true);
        break;
      case "restore":
        requireBackup(path, "Missing restore staging path.");
        await restore(directory, path, force === "true", purge === "true");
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
      case "read-passphrase": {
        const passphrase = readPassphrase(directory);
        if (action === "read-passphrase") process.stdout.write(passphrase);
        break;
      }
      default:
        throw new BackupError("Unknown backup helper action.");
    }
  } catch (error) {
    const message =
      error instanceof BackupError ? error.message : "Could not read or write the backup files.";
    if (!interrupted) {
      process.stderr.write(message + "\n");
      if (action === "check-postgres" && directory === "restore") {
        process.stderr.write("The target signing key was left untouched.\n");
      }
      process.exitCode = 1;
    }
  }
}
