# WS backup and restore runbook

Use this runbook for the self-hosted WS Connect relay and for individual T3 Code
environments. Keep encrypted copies off the source host. Store the decryption
credentials separately, where a maintainer can retrieve them if that host is lost.

## WS Connect relay

The archive contains the entire dedicated PostgreSQL database, including accounts,
password hashes, sessions, teams, memberships, invitations, Library registry data,
Team Host enrollments, grants, approval challenges, personal environment enrollments,
audit events, and the migration ledger. It also contains the Ed25519 Team Host signing key,
the configured issuer, listener, and trusted proxy settings, and a manifest
with table counts and checksums. Vault-era archives record the key IDs needed by
the database. For a provisioned Vault, store the matching keyring under separate escrow. Provision
database roles and credentials, TLS and proxy configuration, DNS, and filesystem
paths separately. Back up each T3 environment separately.

Keep the original signing key and HTTPS issuer when replacing a relay. Team Hosts
pin that key and issuer. If you lose the key, the database can still contain accounts
and Library data, but Team Host access has to be rebuilt. Disable the old
enrollments, unenroll the hosts locally, enroll them again, and recreate grants.
Personal environments pin the same key and issuer, so each owner has to unenroll and
enroll theirs again too.

### Provision the first Vault key

Ordinary traffic can resume after the explicit relay migration while Vault stays
unprovisioned. When you are ready to provision Vault, prepare the staged pair and
verify its escrow before the maintenance window. Set `WS_CONNECT_VAULT_KEY_FILE`
to a new absolute file path in a directory owned by the relay
OS user with mode `0700`. Keep it separate from the Team Host signer. Set `staged_ring` and
`staged_canary` to two unused absolute paths in a separate directory with the same ownership
and mode. Use their real paths so that a directory symlink cannot redirect a write.

```sh
vp run self-hosted:vault-provision -- prepare --out-ring "$staged_ring" --out-canary "$staged_canary"
```

Save the reported generation and key ID as `vault_generation` and `vault_key_id`. Ask the
Vault custodian for a single public X25519 age recipient in `vault_recipient`. Verify that it
belongs to a separate identity from the regular relay backup. When the regular backup uses
age recipients, pass its recipient file for the distinct-recipient check. Keep the Vault age
identity off the relay host.

```sh
./scripts/ws-connect-vault-key-backup.sh backup \
  --key-file "$staged_ring" --canary-file "$staged_canary" \
  --recipient-file "$vault_recipient" --forbid-recipient-file "$relay_recipients" \
  --output-dir "$vault_backups"
```

`vault_backups` is an existing owned directory with mode `0700`. The output directory defaults
to the staged keyring's parent. For passphrase-encrypted regular backups, omit
`--forbid-recipient-file`. Send the encrypted archive to the custodian for independent
verification. The custodian uses their private identity file in an owned `0700` directory,
with mode `0600` on the file.

```sh
./scripts/ws-connect-vault-key-backup.sh verify "$vault_archive" --identity-file "$vault_identity" \
  --expected-generation "$vault_generation" --expected-active-key-id "$vault_key_id"
```

After the custodian confirms the match, stop the relay and hold ingress. If the
relay is still on the previous build, switch to the new build and follow the
[upgrade procedure](../../infra/relay/README.md#upgrading-an-existing-installation)
for any ownership transfer and explicit migration as the maintenance owner.
Apply the serving grants and switch the relay service to the
[restricted serving login](../../infra/relay/README.md#database-roles-and-startup).
Update any separate scheduled backup configuration to use the serving login and
save the live keyring path in the service configuration. With the restricted
login, activate the exact staged pair using a nonsecret operator label, then
verify the database and live keyring together.

```sh
vp run self-hosted:vault-provision -- activate --ring-file "$staged_ring" \
  --canary-file "$staged_canary" --operator "$operator_label"
vp run self-hosted:vault-verify
```

If activation is interrupted, keep the relay stopped and retry with the same staged files.
If prepare itself leaves only one staged file, choose two new unused staged paths. After
successful activation and verification, retire the clear staged copies and preserve the
verified archive with the generation, key ID and its associated database backups.
Start the relay in `ready/disabled`, check `GET /health`, and verify a regular backup
under the updated backup configuration.

To replace a missing or damaged Vault keyring for an existing database, hold ingress and verify the matching
archive with the custodian first. Use `restore` with that archive, its identity file and the
absolute `--target-file` in an owned `0700` staging directory separate from the live
keyring and Team Host signer directories. Use `--force` only to replace an existing
private staging file. With ingress still held, install the verified recovery copy as the
relay OS user's mode-`0600` live keyring, then run `vp run self-hosted:vault-verify`
before restarting.

### Schedule backups

Run relay commands from `infra/relay` in a checkout with the relay migrations and
installed dependencies. The backup script uses Bash, Node, tar, age, and PostgreSQL
client tools. For backup, `psql` and `pg_dump` must match the server's PostgreSQL
major version. For restore, `psql` and `pg_restore` must match the target server's
major version. The script refuses a mismatch and reports both versions. New
manifests record the source server and dump tool majors. Use the archive's source
major for recovery, then handle any major upgrade separately.
Restore requires both clients at 13.22, 14.19, 15.14, 16.10, 17.6 or 18.0 or newer
within their matching major version.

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

As the relay OS user, set `WS_CONNECT_BACKUP_DATABASE_URL` to the URL for the
database to export. The restricted serving login has the read grants needed for a
backup. Set `WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE` and `WS_CONNECT_TEAM_HOST_ISSUER`
from the service configuration. Specify the host, database and login in the URL
itself. Supply the connection credential there and set any required TLS options
explicitly. Use the absolute path to the owner-only Ed25519 PKCS#8 PEM and the canonical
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
a mode-`0700` plaintext work directory under `TMPDIR` for backup, verification and
restore. On a multi-user Linux host, set `TMPDIR` to a nonsymlink local directory
owned by the running user with mode `0700`. A nonsymlink root-owned local parent
with sticky mode `1777` also works. Record the temporary parent used for the job.
The script cleans up after completion or a normal stop. After an abrupt crash,
verify the leftover directory's owner and that its operation has stopped before
removing plaintext staging. After an abrupt stop, also check the backup output
and signing-key directories for leftover staging. The published archive has mode `0600`.

Keep a nonsecret index linking each database archive to its separately verified
Vault escrow archive and generation. Preserve the escrow for every retained snapshot
that lists its key IDs.

### Verify offline

Set `relay_archive` to the archive path and `relay_identity` to the matching
private age identity file. Verify on a trusted machine with space for the
decrypted archive and its contents. The script needs `pg_restore` to list the
dump and read its migration ledger without connecting to a database. It checks
the members, SHA-256 digests, signing-key thumbprint and ledger against the
manifest. It prints the recorded Vault key IDs when the archive has the Vault
migration. Older archives can lack the version fields and Vault inventory. If
the PostgreSQL versions are unavailable, use the backup host's version records to
choose the recovery server's major version.

```sh
./scripts/ws-connect-backup.sh verify "$relay_archive" --identity-file "$relay_identity"
```

### Restore into quarantine

Before restoring a recipient-encrypted archive, compare the archive's checksum
with the checksum saved in the backup custody record during the backup run because
recipient encryption provides confidentiality alone.

1. Verify the trusted archive offline and create an empty PostgreSQL database with
   a fresh name and a dedicated non-superuser maintenance login. The login must
   own no other database, including through role membership, so restored SQL
   cannot exercise owner privileges on another database. From an administrative
   connection, revoke `CONNECT` from `PUBLIC`, the current serving login, any
   previous serving login, and every other login with the privilege. Revoke
   inherited grants from the roles that confer them. Close all existing
   quarantine connections.

   ```sql
   CREATE ROLE ws_connect_quarantine_maintenance LOGIN;
   CREATE DATABASE ws_connect_quarantine OWNER ws_connect_quarantine_maintenance;
   REVOKE CONNECT ON DATABASE ws_connect_quarantine FROM PUBLIC;
   ```

2. Set `WS_CONNECT_RESTORE_DATABASE_URL` to the quarantine database as its
   maintenance owner. Leave the live `WS_CONNECT_DATABASE_URL` available, if
   configured, for the distinct-target check. Put the host, port if needed,
   database and user in the URL authority and path. Use only explicit TLS and
   connection-timeout options in its query. For the relay CLI, supplying
   `sslrootcert`, `sslcert`, or `sslkey` requires TLS with `sslmode=prefer`,
   `sslmode=allow`, or omitted `sslmode`. There is no plaintext fallback
   with those files. `sslrootcert=system` selects the Node trust store. Use it
   with `sslmode=verify-ca` for chain verification with the Node trust store.
   Point
   `WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE` at an absolute destination in a
   separate local directory owned by the operator with mode `0700`.
3. Import the verified archive.

   ```sh
   ./scripts/ws-connect-backup.sh restore "$relay_archive" --identity-file "$relay_identity"
   ```

   Use `--force` to replace an existing quarantine signer after preserving its
   prior copy. The relay verifies the imported counts, ledger and Vault key
   inventory, applies missing migrations to older archives, and records
   `recovery/disabled` with a fresh incarnation. The fence revokes every
   restored relay session, invitation, activation or reset ticket, and Team
   Host grant. It disables pending enrollments and clears link challenges.
   Keep the active enrollment records for review. Previously issued leases and
   sessions on a Team Host follow that host's revocation and expiry rules.
   Personal environment sessions keep renewing until the owner revokes them or
   unenrolls on that environment. If an owner enrolled again after the backup was
   taken, the environment refuses the restored relay's older revision, so they have
   to unenroll there before enrolling again.
   Existing scripts can still supply `--purge-sessions`.

4. Keep the quarantine credential and signer off the serving configuration.
   Preserve the archived HTTPS issuer. If the archive lists Vault keys, select
   the matching escrow from the custody index and have the custodian verify its
   generation and active key with `ws-connect-vault-key-backup.sh verify`. Use
   the escrow helper's `restore --target-file` to stage the verified ring in a
   separate owned `0700` quarantine directory. Leave the database and keys
   offline for account, Team and Vault reconciliation before any cutover.
   The escrow helper authenticates only the active key's canary, and full key
   and item reconciliation occurs when leaving recovery.

If import or verification fails, keep the target isolated and retry into a fresh
empty quarantine after correcting the cause. If the operation stops after the
fence commits, confirm the restored incarnation and use only the signer from
that verified archive, or retry with a fresh quarantine. If the archive's
migration ledger is newer than the helper, use compatible relay code.
Drop an abandoned quarantine database after inspecting it.

### Reconcile the quarantined relay

1. From `infra/relay`, point `WS_CONNECT_DATABASE_URL` at the fenced database
   with its dedicated maintenance login. Keep ingress stopped and serving
   credentials disconnected. For a keyed restore, point `WS_CONNECT_VAULT_KEY_FILE`
   at the verified ring staged in step 4 above. Leave it unset for a keyless
   restore. Read the current `restore_incarnation` from `ws_vault_state` over
   the maintenance connection, then close that connection before running the
   recovery commands.
2. Independently verify each retained account owner, including at least one
   installation administrator. Supply one fresh owner-held UTF-8 password line
   on stdin for each account. Use a confidential input and keep the password out
   of command arguments, files, shell history, and operator labels. In Bash,
   read it without echo and pipe it with the shell's built-in `printf`.

   ```bash
   IFS= read -rs owner_password
   printf '%s\n' "$owner_password" | vp run self-hosted:vault-recover-account -- \
     "$verified_username" --password-stdin --operator "$operator_label"
   unset owner_password
   ```

   An operator label is a nonblank printable string of at most 64 UTF-8 bytes.
   Use an operator identifier and exclude account data. A verified recovery
   revokes the account's old sessions and invitations and records the recovery
   for this restore. If an independently verified roster needs repair before
   reconciliation, run the Team command for an active enabled account. The
   repaired Team keeps its archive state.

   ```sh
   vp run self-hosted:vault-team-recover -- "$team_id" "$verified_username" \
     --role "$team_role" --operator "$operator_label"
   ```

3. Compare the backup inventory to current account, closure, Team roster, and
   item history. Prepare an owned regular UTF-8 JSON plan of at most 16 MiB.
   Keep the file free of symlinks and group or other write access. Use its real
   path without symlinked parent directories. Use canonical lowercase UUIDs. Include the following members exactly once.

   | Member               | Contents                                                                                            |
   | -------------------- | --------------------------------------------------------------------------------------------------- |
   | `version`            | `1`                                                                                                 |
   | `restoreIncarnation` | The current restore's UUID                                                                          |
   | `accounts`           | `{userId,role}` for each independently recovered active enabled account                             |
   | `closedAccounts`     | UUIDs of accounts whose closure you verified                                                        |
   | `teams`              | Every restored Team as `{teamId,archived,members}` with the exact roster as `{userId,role}` entries |
   | `retainItems`        | Every current item revision to keep as `{spaceId,itemId,version}`                                   |

   Use `admin` or `member` for each role, a boolean for `archived`, and a positive
   32-bit integer for each item version. List a kept active administrator for
   installation access and at least one eligible administrator on every active
   Team. Put only identifiers and dispositions in the plan. Applying it disables
   omitted active accounts, retains closed usernames and Private spaces, and
   purges unlisted ciphertext from all spaces while keeping allocation IDs.
   Include any ciphertext you need to keep from a closed account or archived
   Team. Review the purged item count before approving the exact digest.

   ```sh
   vp run self-hosted:vault-reconcile -- --plan-file "$plan_file" --operator "$operator_label"
   vp run self-hosted:vault-reconcile -- --plan-file "$plan_file" --operator "$operator_label" \
     --confirm-digest "$reviewed_sha256_digest"
   ```

   Use the complete `sha256:<64 lowercase hex characters>` value from the preview.
   Keep the approved plan with the restore record. The receipt binds its digest,
   and the installation audit records reconciliation. Repeat the preview and
   apply after any later offline password or roster change.

4. Verify the complete escrow and retained envelopes and commit the exit.

   ```sh
   vp run self-hosted:vault-exit-recovery -- --operator "$operator_label"
   ```

   A verified keyed target exits to `ready/disabled`. A generation-zero target
   with no active key, canaries, or items exits to `unprovisioned/disabled` and
   can serve ordinary traffic after publication. If the receipt, escrow, or any retained item fails
   verification, keep the target quarantined and correct the evidence and plan.

5. Treat database publication as a separate cutover. After a successful exit,
   replace the old serving credential, configure the restricted serving login
   and verified signer. For a keyed target, configure the matching ring and run
   `self-hosted:vault-verify`. For an unprovisioned target, leave
   `WS_CONNECT_VAULT_KEY_FILE` unset. Start the Vault-aware relay, verify health,
   and reopen ingress. Keep the old relay and its credential
   disconnected. Review Team Host enrollments and grant access again only from
   current evidence.

   To enable Vault after this restore, keep ingress held and follow the
   [offline enable procedure](../../infra/relay/README.md#enable-or-withdraw-vault).
   First [provision a key](#provision-the-first-vault-key) for an unprovisioned target.
   Verify each Vault account owner again after the enable cut. Password
   recovery during reconciliation establishes ordinary access after exit.

### Recover a forgotten administrator password

Run the command with `vp` from `infra/relay` with the serving login for the
existing, fully migrated relay database. Pipe one fresh UTF-8 password line to
stdin. Use at least 12 Unicode characters and at most 256 UTF-8 bytes.

```bash
IFS= read -rs owner_password
printf '%s\n' "$owner_password" | vp run self-hosted:reset-admin-password -- \
  "$admin_username" --password-stdin
unset owner_password
```

The account must be an enabled installation administrator. The command
replaces its password, revokes its sessions and invitations, and clears its
Vault admission. In a fenced restore, use the quarantine login. The reset
also clears the current reconciliation receipt in this mode.

For a Vault owner, independently verify the person and use the offline
`self-hosted:vault-recover-account` procedure with the maintenance owner, a
fresh password on stdin and a named operator. This records recovery in any
lifecycle and admits the owner only in `ready/exception`. Use the
[offline mode procedure](../../infra/relay/README.md#enable-or-withdraw-vault)
to withdraw Vault, retain the matching keyring for its ciphertext, or enable
again with fresh owner verification.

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

On macOS and Linux, restore accepts V1 and portable V2 archives and seals the
restored secrets with the destination home's key. Restore into an empty home
or use `--replace` for a settled sealed home. Upgrade a populated legacy
destination first or choose an empty home. Windows restores V1 into a legacy
home. Keep a verified V1 archive for rollback to a reader that only supports V1.

Keep the archive outside the destination home, including paths that reach it
through symlinks. Use a writable local filesystem for sealed restore and
recovery. APFS, local external volumes, and supported Linux filesystems such
as ext4, XFS and Btrfs qualify, including encrypted disks and volume roots.
Network filesystems, FUSE, read-only mounts and nested mounts inside the
destination are refused.

Sealed restore and recovery on macOS and Linux also require `launchd` or a
reachable `systemd --user` manager to confirm no T3 Code service owns the home
(matching `t3 secrets-store`). Hosts without a reachable user service manager,
such as containers or WSL without systemd, must restore on a host that has one.
`t3 backup recover` applies to macOS and Linux; on Windows, sealed restore does
not run and `t3 backup recover` reports no pending restore.

`--replace` keeps the previous managed members in a private rollback folder.
Create and verify a separate backup before replacement if you need a complete
copy of the previous environment. Keep the matching key for any sealed data.

### Recover an interrupted restore

Stop the service and quit Desktop for this home. With a compatible maintenance
build, run `t3 backup recover --base-dir <dir>` using the destination directory
from the interrupted restore. Recovery needs neither the archive nor its
passphrase. It discards unfinished staging or completes a committed restore
and prints any retained rollback path. If recovery reports a conflict, keep the
home stopped and preserve the journal, staging directory and rollback folder.

Do not run an older build against this home during restore or recovery. Older
builds can ignore the restore journal and change files such as `service.env`,
reclaim markers and expired upload data. Restore cannot detect every such
change, including in-place edits that preserve the checked file metadata.
Recovery after reboot uses the files' identities on the currently mounted
volume. Keep the home, staged files and rollback files together on that same
filesystem even if the OS assigns it a different device number after reboot.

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
`t3 backup verify --help`, `t3 backup restore --help`, or `t3 backup recover --help`.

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
| `Could not verify the service manager has no running T3 Code service.`                                                                 | Run `t3 service status --base-dir <dir>` and verify `systemd --user` or `launchd` can confirm T3 Code is stopped. Hosts without a reachable user service manager cannot run sealed restore or recovery.                                               |
| `Could not verify the service manager is stopped for this T3 home.`                                                                    | Run `t3 service status --base-dir <dir>`, stop any running service, and ensure `launchd` or `systemd --user` can confirm it exited.                                                                                                                   |
| `The installed launcher cannot start a sealed secret store. Install a compatible launcher while the home is legacy.`                   | Install a compatible T3 Code launcher (`t3 service status --base-dir <dir>`) before restoring into a managed home.                                                                                                                                    |
| `Move the backup archive outside the restore target before restoring.`                                                                 | Move the archive outside the destination home and any symlinks resolving into it before retrying.                                                                                                                                                     |
| `Restore requires a supported local filesystem. Choose a different base directory.`                                                    | Choose a writable local filesystem (APFS, ext4, XFS, Btrfs, or a supported local disk) instead of network, FUSE, read-only, or nested-mount destinations.                                                                                             |
| `Restore into an empty base directory or upgrade the target secret store to V2.`                                                       | Choose an empty `--base-dir` or upgrade the destination's secret store to V2 first. Sealed restore does not overwrite populated legacy homes.                                                                                                         |
| `The T3 home at <dir> has an unfinished backup restore. Run \`t3 backup recover --base-dir <dir>\` ...`                                | Keep T3 Code and Desktop stopped, avoid older builds on this home, and run `t3 backup recover --base-dir <dir>` with a compatible maintenance build before starting T3 Code again.                                                                    |
| `Could not recover the restore safely. Keep the server stopped and preserve the journal and staged state.`                             | Keep the server stopped and preserve the restore journal, staging directory, and rollback folder, then run `t3 backup recover --base-dir <dir>` (keep `--new-identity` if retrying a clone restore).                                                  |
| `This T3 home already contains state. Use --replace to move it into a rollback folder before restoring.`                               | Choose an empty home, or pass `--replace` if you intend to replace the managed state and keep the previous state for rollback.                                                                                                                        |
| `Could not publish the restored state. The previous state was kept.`                                                                   | Restore undid the moves it made. Check the destination's permissions and free space, correct the problem, and retry.                                                                                                                                  |
| `Could not undo all restore changes. Keep the server stopped and inspect the rollback folder at <path>.`                               | Keep T3 stopped. Preserve the printed rollback folder and use it to reconcile the previous state with the partially restored target.                                                                                                                  |
| `Could not undo all restore changes. Keep the server stopped and inspect the T3 home.`                                                 | Keep T3 stopped. Inspect the home for partial state and retry into an empty home after correcting the cause.                                                                                                                                          |

## Restore drill

1. **Relay.** Verify a recent archive offline, then restore it against a scratch
   PostgreSQL database and a separate signing-key path using the steps above.
   Confirm that the old and current serving logins cannot connect. Compare the
   issuer and retained accounts, Library revisions and enrollments with the snapshot.
   Confirm `recovery/disabled` with a fresh incarnation and no restored sessions,
   invitations, Team Host grants or link challenges. Record the archive, the
   PostgreSQL and `pg_dump` versions, the matching escrow index entry, and the result.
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

   For a replacement drill on macOS or Linux, use a settled sealed destination
   and verify a separate backup of it before adding `--replace`. Keep the printed
   `backup-rollback-*` directory protected until validation is complete. If the
   restore was interrupted, run `t3 backup recover --base-dir "$target_t3_home"`
   with the service stopped and Desktop fully quit before validating the result.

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
The [first Vault key procedure](#provision-the-first-vault-key) covers escrow backup, verification,
and keyring restore. The escrow tool was exercised on macOS with real age identities.
Linux x86_64 filesystem qualification is pending.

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
