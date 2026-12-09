# WS backup and restore runbook

Use this runbook for the self-hosted WS Connect relay and for individual T3 Code
environments. Keep encrypted copies off the source host. Store the decryption
credentials separately, where a maintainer can retrieve them if that host is lost.

## WS Connect relay

The archive contains the entire dedicated PostgreSQL database, including accounts,
password hashes, sessions, teams, memberships, invitations, Library registry data,
Team Host enrollments, grants, approval challenges, audit events, and the migration
ledger. It also contains the Ed25519 Team Host signing key,
the configured issuer, listener, and trusted proxy settings, and a manifest
with table counts and checksums. Provision database
roles and credentials, TLS and proxy configuration, DNS, and filesystem paths
separately. Back up each T3 environment separately.

Keep the original signing key and HTTPS issuer when replacing a relay. Team Hosts
pin that key and issuer. If you lose the key, the database can still contain accounts
and Library data, but Team Host access has to be rebuilt. Disable the old
enrollments, unenroll the hosts locally, enroll them again, and recreate grants.

### Schedule backups

Run relay commands from `infra/relay` in a checkout with the relay migrations and
installed dependencies. The backup script uses Bash, Node, tar, age, and PostgreSQL
client tools. For backup, `psql` and `pg_dump` must match the server's PostgreSQL
major version. For restore, `psql` and `pg_restore` must match the target server's
major version. The script refuses a mismatch and reports both versions. New
manifests record the source server and dump tool majors. Use the archive's source
major for recovery, then handle any major upgrade separately.

Choose one encryption method.

- **Age recipient (preferred for unattended backups).** Keep the private age
  identity on the recovery side. Give the backup account only the public recipient
  file, whose path is `relay_recipients` below.
- **Passphrase.** Use `--passphrase-file` in place of the recipient or identity file
  option in all three operations. Install `expect` and set `relay_passphrase` to
  a readable, owner-only regular file with one printable UTF-8 passphrase line
  of up to 512 bytes. Set its mode with `chmod 600 "$relay_passphrase"`. If the
  file fails validation, the script prints
  `Supply an owner-only regular passphrase file containing one UTF-8 passphrase line of up to 512 bytes.`
  The backup process needs that file during each run. Keep the recovery copy of
  the passphrase in a separate secret store.

As the relay OS user, load `WS_CONNECT_DATABASE_URL`,
`WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE`, and `WS_CONNECT_TEAM_HOST_ISSUER` from
the service configuration. The database URL needs an explicit host, database and
user. Use the absolute path to the owner-only Ed25519 PKCS#8 PEM and the canonical
HTTPS origin without a trailing slash. Load any configured `WS_CONNECT_HOST`,
`WS_CONNECT_PORT`, and `WS_CONNECT_TRUSTED_PROXY_IP` overrides too. Set
`relay_backups` to an existing private output directory.

```sh
./scripts/ws-connect-backup.sh backup --recipient-file "$relay_recipients" --output-dir "$relay_backups"
```

Run it once, then schedule it nightly under the same OS user with the same
working directory, environment, and tool paths. Alert on a nonzero exit and
copy the printed `ws-connect-*.tar.gz.age` archive to off-host storage after a
successful run. Backup can run while the relay serves traffic. The script uses
private plaintext scratch files under `TMPDIR` for the dump and signing key and
publishes a mode-`0600` encrypted archive.

### Verify offline

Set `relay_archive` to the archive path and `relay_identity` to the matching
private age identity file. Verify on a trusted machine with space for the
decrypted archive and its contents. The script needs `pg_restore` to list the
dump, without a database connection. It checks the members, SHA-256 digests and
signing-key thumbprint, and reports the source server and dump tool versions when
available. Older manifests can lack the version fields. If the versions are
unavailable, use the backup host's version records to choose the PostgreSQL major.

```sh
./scripts/ws-connect-backup.sh verify "$relay_archive" --identity-file "$relay_identity"
```

### Restore on the same or a replacement host

1. Verify a trusted archive offline. Stop the relay and keep traffic away from the
   destination while you restore and reconcile access. On a replacement host,
   keep the original relay offline before taking over its issuer.
2. Provision an empty, dedicated database. Point `WS_CONNECT_DATABASE_URL` at it
   with a role allowed to restore the dump and apply migrations. Point
   `WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE` at the absolute destination key path
   in an existing writable private directory. Preserve any existing key
   separately before using `--force`.
3. Restore with `--purge-sessions` after an incident or when using an older
   snapshot. It deletes all restored relay sessions, so users must sign in
   again. Omit the flag only when you intend to keep the snapshot's sessions.

   ```sh
   ./scripts/ws-connect-backup.sh restore "$relay_archive" --identity-file "$relay_identity" --purge-sessions
   ```

   Add `--force` to replace an existing regular signing-key file. The database
   must still be empty. Restore imports the dump in one transaction and checks its
   table counts against the archive manifest. It applies known pending migrations
   and verifies the resulting counts before any session purge and key installation.
   When a restore applies the Teams migration to a single-team archive, it checks
   that the original team ID is now the default team ID.

4. Apply the settings printed on success. Preserve the archived issuer and
   configure the listener and trusted proxy for the destination host. Check
   which accounts, passwords, enrollments and grants were current at the
   snapshot time. A stale restore can re-enable disabled accounts, restore old
   passwords and sessions, revive revoked grants, and rewind Library revisions.
   Restrict access while you reapply later account and grant changes and reset
   passwords as needed.
5. Start the relay with its usual service configuration. Check `/health` through
   the proxy, sign in, open an expected Library revision, and obtain a Team Host
   assertion for a known enrollment before reopening access.

| Refusal or failure                                                                                      | What to do                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Missing tool or flag value, invalid or unreadable age key file, or unwritable output directory          | Check the tool paths, supply exactly one encryption method, and use valid, readable age inputs and an existing writable directory. A pre-existing archive is kept.    |
| `Supply an owner-only regular passphrase file containing one UTF-8 passphrase line of up to 512 bytes.` | Use a readable regular file with one printable UTF-8 passphrase line of up to 512 bytes and set its mode with `chmod 600 "$relay_passphrase"`.                        |
| Invalid issuer, database URL, signing key or key path                                                   | Use the relay's canonical HTTPS origin and explicit PostgreSQL URL. Use an absolute key path in a writable directory and an owner-only Ed25519 PKCS#8 PEM for backup. |
| Decryption, archive layout, checksum, signing-key or dump listing failure                               | Confirm the decryption credential and compatible `pg_restore`. Retrieve another trusted copy if verification still fails.                                             |
| PostgreSQL version mismatch                                                                             | Select client tools with the server's major version on `PATH` and retry. Confirm the restore database uses the archive's source major.                                |
| Snapshot, connection or permission failure                                                              | Confirm the exact database and role and check that the source is migrated. On restore, confirm the role can create the archived objects and apply migrations.         |
| Active `ws-connect` connection                                                                          | Stop the relay and wait for its connections to close. Keep other writers away too.                                                                                    |
| Target database already contains tables                                                                 | Point at a fresh empty database.                                                                                                                                      |
| Unknown migration or a ledger that disagrees with the manifest                                          | For an unknown migration, use the checkout that made the archive or a newer compatible checkout. For a missing or inconsistent ledger, use another verified archive.  |
| Target signing key exists or is an unsafe file type                                                     | Use a new path, or preserve the existing regular file and opt in with `--force`. Choose a regular file path in place of a symlink or directory.                       |
| Import finished, but a count, migration, session purge or key installation step failed                  | Keep the relay stopped. Preserve the error output and inspect the target. Correct the reported problem and retry into a fresh empty database.                         |

### Recover a forgotten administrator password

Run the recovery command with `vp` from `infra/relay` on the relay host. Point
`WS_CONNECT_DATABASE_URL` at the existing relay database. Set
`admin_username` to the administrator's username and use `admin_password_file`
for a private file containing one new UTF-8 password line of at least 12 Unicode
characters and at most 256 bytes.

```sh
vp run self-hosted:reset-admin-password -- "$admin_username" --password-stdin < "$admin_password_file"
```

The command applies pending relay migrations before checking the account. An
enabled installation administrator with an active account can recover access.
The command changes the password, revokes the administrator's sessions, and
records the recovery in one transaction. Remove the temporary password file
after use and sign in again with the new password.

## One T3 environment

For interactive commands and service control on an installed server, use
[Running T3 Code in the background](../user/background-service.md#back-up-and-restore-an-environment).

Destructive maintenance (`t3 backup restore`, `t3 doctor --fix`) coordinates
through the home's owner and layout locks, which older binaries predating the
layout lock ignore. Before running destructive maintenance, stop the background
service and desktop app for that home and use the same build for the CLI, the
backup command, and the service launcher.

For a managed home, settle any pending update or deferred restart before
maintenance. Confirm the installed unit points to a guard-capable launcher and
keep the previous complete runtime available. On macOS, the installed launcher
copy under `runtime/launcher` has its own version witness. A remote update can
change the selected runtime without replacing that copy. For a Desktop-managed
home, quit Desktop and retain the previous app bundle. Check its bundled server
entry directly when qualifying it for rollback.

Before copying or replacing SQLite during a service trial, the launcher checks
the live layout and both journals and checks the exact candidate and fallback
builds against the database each would use. An admitted archive restore changes
the physical database image identity, even when it preserves the environment
identity. The launcher refuses a trial snapshot from a different image,
including when you pass `--accept-unproved-snapshot`.

While a service update is pending, the launcher reserves the physical state
directory, including for restores addressed through another T3 home. Run
`t3 service status` or `t3 status` for the home named in the refusal. If it is
parked, follow the recovery step in the output and keep the snapshot under
`runtime/db-backup`. For an update that cannot resume, see
[abandoning a pending update](../user/background-service.md#troubleshooting)
before retrying a restore or starting Desktop.

- **Move or recover the original.** Restore without `--new-identity` to keep the
  environment ID, link keys, and access state. The restored copy is the original
  environment. Keep the old copy stopped from cutover onward. Start at most one
  copy, including during a rollback.
- **Clone alongside the original.** Restore with `--new-identity`. The clone
  gets a fresh environment ID and link key and starts unlinked and unenrolled.
  Pair clients and approve devices again. Set up its own T3 Connect or tunnel
  access, enroll it separately as a Team Host and recreate its grants, and
  reconnect any peers. Reauthorize MCP clients, reissue guest links, and use the
  clone's new scheduled-task webhook URLs. Review restored schedules and queued
  tasks before putting a clone into service.

This build restores V1 archives into legacy homes. A sealed home produces a
portable V2 archive, including when its secret store is empty. Verify V2 with
a compatible T3 Code build on macOS or Linux using the archive and its
passphrase. Keep a verified V1 archive for any rollback that needs an older
reader. Use a build that supports portable restore before replacing a sealed
home or restoring a V2 archive.

The archive holds a committed SQLite snapshot, settings, identity files,
`service.env`, T3-managed secrets, Library data, and attachments unless you
pass `--no-attachments`. The host's sealing key, coordination files, transition
journals, parked images and secret-request file deliveries stay on the source
host. The database and files are read separately. Keep project directories,
worktrees and Git history separately and restore the expected workspace paths
before running tasks. Provider sign-ins in provider homes and keychains stay
where they are. A clone under the same OS account can still use
those sign-ins, and the archive carries T3-managed provider and integration
credentials to the destination. On a shared machine, use a separate OS account
and provider homes for a separate operator. Review restored credentials and
service environment overrides before starting the clone.

Archives have a 64 GiB total limit on decompressed file contents. Individual
database, Library and attachment files can be up to 32 GiB each. Configuration,
themes and secrets can be up to 16 MiB per file, and identity files up to 4 KiB
each. The manifest has a separate 32 MiB limit. Allow disk space for the private
encrypted copy and extracted non-store files during verification on macOS and
Linux. That scratch can contain credentials from settings, the database, or
`service.env`. Legacy restore also needs space for temporary compressed data
and any previous state kept as rollback.

### Schedule environment backups

Set `source_t3_home` to the source home, `environment_backups` to an existing
private output directory, and `environment_passphrase` to a private passphrase
file. Run this as a nightly script while the server is running. SQLite and the
sealed secret store can continue to accept writes during the backup. Give each
run a new archive path, including retries or jobs that start in the same second.

```sh
backup_stamp=$(date -u +%Y%m%dT%H%M%SZ) || exit 1
environment_archive="$environment_backups/environment-$backup_stamp.t3backup"
t3 backup create "$environment_archive" --base-dir "$source_t3_home" --passphrase-file "$environment_passphrase" &&
  t3 backup verify "$environment_archive" --passphrase-file "$environment_passphrase"
```

Alert on a nonzero exit. Copy the verified archive off the source host and
keep its passphrase in a separate store.

### Refusals and failures

For argument or flag errors, use `t3 backup create --help`,
`t3 backup verify --help`, or `t3 backup restore --help`.

| Message                                                                                                                                | What it means and what to do                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Use --passphrase-file when running without a terminal.`                                                                               | A script cannot answer the prompt. Pass a readable private file with `--passphrase-file`.                                                                                                                                                             |
| `Could not read the passphrase file.`                                                                                                  | Check the passphrase file path and the backup user's read permissions.                                                                                                                                                                                |
| `The passphrase file must contain 1 to 4096 bytes.`                                                                                    | The file has zero bytes or exceeds the limit. Supply a file of 1 to 4096 bytes.                                                                                                                                                                       |
| `The passphrase file is empty.`                                                                                                        | The file has no passphrase after the trailing newline is removed. Use a file containing the passphrase.                                                                                                                                               |
| `Enter a non-empty passphrase.`                                                                                                        | The terminal prompt received an empty answer. Rerun and enter the passphrase.                                                                                                                                                                         |
| `The passphrases did not match.`                                                                                                       | The two creation prompts received different answers. Rerun and enter the same passphrase twice.                                                                                                                                                       |
| `An archive already exists at that path. Choose a new destination.`                                                                    | The existing archive was kept. Choose an unused filename.                                                                                                                                                                                             |
| `Could not authenticate the backup.`                                                                                                   | Check the passphrase and rerun `t3 backup verify`. If it is correct, use another trusted copy.                                                                                                                                                        |
| `Backup authentication was interrupted.`                                                                                               | Verification or restore was interrupted while authenticating the archive. Retry once the interruption is resolved.                                                                                                                                    |
| `The backup archive header is invalid.`                                                                                                | Run `t3 backup verify` on an intact copy.                                                                                                                                                                                                             |
| `This build cannot read the backup archive version here.`                                                                              | Run `t3 backup verify` with a compatible T3 Code build.                                                                                                                                                                                               |
| `This build restores V1 archives only.`                                                                                                | Verify the portable archive or restore it using a compatible build.                                                                                                                                                                                   |
| `Could not read the backup archive.`                                                                                                   | Check the input path, read permissions and storage availability, then rerun `t3 backup verify`.                                                                                                                                                       |
| `A sealed backup record failed authentication.`                                                                                        | Run `t3 backup verify` on another trusted copy.                                                                                                                                                                                                       |
| `Secret-store cleanup is pending.`                                                                                                     | Stop the server and run `t3 secrets-store recover --base-dir <dir>`, then retry create.                                                                                                                                                               |
| `The secret-store layout is changing or could not be proved stable.`                                                                   | Run `t3 secrets-store status --base-dir <dir>` and retry create once the layout is stable.                                                                                                                                                            |
| `The secret-store writer is busy.`                                                                                                     | Wait for the writer to finish and rerun `t3 backup create`.                                                                                                                                                                                           |
| `The sealed secret store exceeds the backup's open-file budget.`                                                                       | Finish other backups, check the process's descriptor limit, and retry create.                                                                                                                                                                         |
| `This build cannot back up sealed stores with more than 4096 records.`                                                                 | Backing up this store requires a build that supports a larger sealed inventory.                                                                                                                                                                       |
| `A secret record exceeds the 16 MiB backup limit.`                                                                                     | Inspect the sealed store with `t3 secrets-store status --base-dir <dir>` before retrying.                                                                                                                                                             |
| `A backup secret record exceeds the 16 MiB limit.`                                                                                     | Check the source before retrying create or verify another trusted archive.                                                                                                                                                                            |
| `A sealed secret record could not be read or authenticated.`                                                                           | Run `t3 secrets-store status --base-dir <dir>` before retrying.                                                                                                                                                                                       |
| `Could not write the backup archive. Check permissions and available disk space.`                                                      | Check free space and write permissions in `TMPDIR` and, for create, in the archive directory. Creating an archive also requires a destination that supports hard links.                                                                               |
| `Could not read the T3 home for backup. Check that the required files exist and that archived paths are regular files or directories.` | Confirm the source home, its `userdata/statev2.sqlite` and `userdata/environment-id`, and the types and permissions of the archived paths.                                                                                                            |
| `Could not read or prepare the environment identity.`                                                                                  | Check that `userdata/environment-id` is readable, nonempty, and at most 4 KiB. When cloning, check the source `service.env` for credential entries that cannot be parsed and removed safely. Correct the source and create a new archive if possible. |
| `A backup source file was unreadable, unsafe, or changed size during backup.`                                                          | Check that the source files are regular and readable. Pause changes to the files and retry.                                                                                                                                                           |
| `The backup contains an unsafe, unsupported, or duplicate member, or exceeds its size limits.`                                         | For create, check the size limits and fix unsafe paths and case-insensitive name collisions. For verify or restore, retrieve another trusted archive.                                                                                                 |
| `The backup manifest is missing, invalid, or disagrees with its members.`                                                              | The manifest is too large, malformed, missing, or inconsistent with the archive's files or checksums. Create a fresh backup or retrieve another trusted copy.                                                                                         |
| `The backup's compressed TAR payload is invalid.`                                                                                      | The authenticated archive has an unreadable compressed payload. Create a fresh backup or retrieve another trusted copy.                                                                                                                               |
| `Could not snapshot the T3 database. Check that it exists and can be read.`                                                            | Confirm that the source SQLite database is readable and healthy, then retry the backup.                                                                                                                                                               |
| `The backup database failed its SQLite integrity or migration history check.`                                                          | Check the source database's integrity and migration history before making a new backup, or choose another verified archive.                                                                                                                           |
| `The environment identity or SQLite migration history does not match the backup manifest.`                                             | The extracted identity or migration history disagrees with the manifest. Create a fresh backup or use another verified archive.                                                                                                                       |
| `This build cannot restore the backup's database history at migration N. Restore with a compatible T3 Code version.`                   | The build does not recognize the reported migration history. Restore with the T3 version that wrote it or a compatible newer one.                                                                                                                     |
| `Could not migrate or rebuild search in the backup database.`                                                                          | The extracted database could not be prepared for restore. Check scratch space and retry with a compatible build or use another verified archive.                                                                                                      |
| `Could not prepare the restore target. Check its permissions, disk space, and directory layout.`                                       | Check that the destination and its `userdata` layout are valid, writable, and have room for staging. Fix the target or choose another home.                                                                                                           |
| `A T3 Code server owns this home or its recorded process is still alive. Stop the server before restoring.`                            | Stop the service or desktop backend that owns the home and wait for its process to exit before retrying.                                                                                                                                              |
| `This T3 home already contains state. Use --replace to move it into a rollback folder before restoring.`                               | Choose an empty home, or pass `--replace` if you intend to replace the managed state and keep the previous state for rollback.                                                                                                                        |
| `Could not publish the restored state. The previous state was kept.`                                                                   | Restore undid the moves it made. Check the destination's permissions and free space, correct the problem, and retry.                                                                                                                                  |
| `Could not undo all restore changes. Keep the server stopped and inspect the rollback folder at <path>.`                               | Keep T3 stopped. Preserve the printed rollback folder and use it to reconcile the previous state with the partially restored target.                                                                                                                  |
| `Could not undo all restore changes. Keep the server stopped and inspect the T3 home.`                                                 | Keep T3 stopped. Inspect the home for partial state and retry into an empty home after correcting the cause.                                                                                                                                          |

## Restore drill

1. **Relay.** Verify a recent archive offline, then restore it against a scratch
   PostgreSQL database and a separate signing-key path using the steps above.
   Keep it isolated from real relay traffic. Compare the issuer printed by
   restore with the source issuer. Check accounts, Library revisions, enrollments
   and grants against the snapshot. Check that session counts match the selected
   purge policy. Record the archive, any PostgreSQL and `pg_dump` versions printed
   by verify, and the result.
2. **Environment.** Use a disposable source home and a scratch destination. Set
   `source_t3_home`, `target_t3_home`, and `environment_archive` to absolute
   paths. Set `environment_passphrase` to a private file holding the backup
   passphrase. Stop any service or desktop backend that owns the destination
   before restoring. For a drill with an existing archive, start with verification.

   ```sh
   t3 backup create "$environment_archive" --base-dir "$source_t3_home" --passphrase-file "$environment_passphrase"
   t3 backup verify "$environment_archive" --passphrase-file "$environment_passphrase"
   t3 backup restore "$environment_archive" --base-dir "$target_t3_home" --passphrase-file "$environment_passphrase" --new-identity
   ```

   Add `--replace` only to replace an occupied home. T3 moves its previous managed
   state to a private `backup-rollback-*` folder and prints the path. Keep that
   folder protected and available until validation is complete.

3. **Compare the environment.** Check a known thread and search result, a Library
   revision and selection, settings and an attachment if one was included.
   For a clone, confirm a different environment ID and no inherited client
   sessions, links or Team Host enrollment before enabling connections. For a
   move, confirm the original ID with only one copy online. For a replacement,
   also check that the old state is available in the reported rollback folder.

Environment verification authenticates the archive and checks member paths,
checksums, identity and SQLite integrity using scratch space. An intact archive
can verify even if the restore build cannot read its migration history. Use a
compatible build for that archive.

## Verification limits

The environment procedure was checked with the source CLI on macOS. Windows,
the packaged single-file executable, and restores across volumes remain
unverified. Keep `TMPDIR` and the destination T3 home on the same filesystem for
the environment drill. Relay archives cover the current database and signing key.
Vault escrow-key backup and recovery will need a separate procedure when the vault ships.

## Convert or roll back the local secret store

Use a compatible T3 Code build with the server and its background launcher or Desktop app stopped. Keep them stopped until the command reports a settled layout. Pass the same explicit T3 home to every command.

```sh
t3 secrets-store status --base-dir /path/to/t3-home
t3 secrets-store upgrade --base-dir /path/to/t3-home --backup /path/to/legacy.t3backup
```

Create the archive first with `t3 backup create <archive> --base-dir <dir>`.
Upgrade requires a verified V1 archive from this home. Downgrade requires a
verified V2 archive from this home. Both commands prompt for the archive
passphrase. Pass `--passphrase-file <path>` to read it from a file instead.
Conversion requires a writable local filesystem that supports atomic exchange.

Complete any pending service update before converting. A boot-service home needs an installed launcher that supports the sealed store. The upgrade verifies the selected runtime and the pinned rollback version. Supply `--previous-build <version>` if you pinned a different installed rollback build. If the upgrade reports an active legacy secret-file delivery, let that delivery expire before retrying.

Do not power off while conversion runs. If interrupted, run `t3 secrets-store recover --base-dir <dir>` with the server stopped. `t3 secrets-store recover --base-dir /path/to/t3-home` discards an unpublished candidate or completes a verified commit. Keep a home stopped if recovery reports a key, identity or manifest mismatch. Restore a verified matching disk and key pair before attempting recovery again.

Downgrade exports the **current** records to the legacy plaintext layout, including changes and deletions made since conversion. For a boot service, use `t3 secrets-store downgrade --base-dir /path/to/t3-home --backup /path/to/sealed.t3backup --previous-build <version>`. On macOS Desktop, use `--desktop-rollback "/absolute/path/to/prior/T3 Code.app"` in place of `--previous-build`. Start the pinned prior runtime only after downgrade and cleanup finish. The prior build cannot retry relocated secret-file deliveries. Already issued paths remain subject to their existing leases.

The sealed store keeps its key under the T3 home's `private-keys` directory. A copy of `userdata` alone cannot open the sealed records. This build can create and verify archives from both layouts. Restore accepts V1 archives.
