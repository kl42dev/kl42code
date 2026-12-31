# T3 Connect Relay

> [!NOTE]
> Sign in to T3 Connect from the app under Settings > Sharing & access.

The relay is the hosted control plane for T3 Connect. It helps clients discover and connect to
remote environments, manages the cloud-side records needed for those connections, and delivers
optional mobile notifications and Live Activities.

The relay is intentionally not in the hot path for normal T3 Code traffic. After a client connects,
regular API and WebSocket traffic goes directly between that client and the selected environment.
See the [T3 Connect architecture note](../../docs/internals/t3-connect.md) for the larger system
design.

## Responsibilities

The relay currently owns:

- Linking T3 Code environments to a cloud account.
- Provisioning and tracking managed environment endpoints.
- Issuing short-lived credentials used to connect clients to linked environments.
- Listing linked environments and registered mobile devices for an account.
- Registering mobile notification preferences and APNs or FCM tokens.
- Receiving published agent activity and delivering notifications or Live Activity updates.
- Persisting relay state and exposing relay-specific traces for diagnostics.

The environment server and relay have separate credentials and trust boundaries. Read
[Environment Authentication Profile](../../docs/internals/environment-auth.md) before changing token,
credential, or authorization behavior.

## Code Map

- [`alchemy.run.ts`](./alchemy.run.ts) defines the deployed Alchemy stack.
- [`src/worker.ts`](./src/worker.ts) wires Cloudflare bindings, runtime layers, queues, and HTTP APIs.
- [`src/http/Api.ts`](./src/http/Api.ts) contains the relay HTTP handlers and authentication
  boundaries.
- [`src/environments`](./src/environments) contains environment linking, credentials, endpoint
  provisioning, and connection flows.
- [`src/agentActivity`](./src/agentActivity) contains mobile device registration, activity state,
  APNs and FCM delivery, and queue processing.
- [`src/auth`](./src/auth) contains relay token and DPoP proof handling.
- [`src/persistence/schema.ts`](./src/persistence/schema.ts) defines persisted relay state. Keep
  schema and migration changes together.

Shared request and response schemas live in
[`packages/contracts/src/relay.ts`](../../packages/contracts/src/relay.ts). Shared client-side relay
calls live in
[`packages/client-runtime/src/relay/managedRelay.ts`](../../packages/client-runtime/src/relay/managedRelay.ts).

## Working Locally

Install dependencies from the repository root, then run relay-focused checks from this directory:

```sh
vp install
cd infra/relay
vp test run
vp run typecheck
```

To run a smaller test set while iterating:

```sh
vp test run src/environments/EnvironmentLinker.test.ts
```

Before considering a change complete, run the repository-wide checks from the root:

```sh
vp check
vp run typecheck
```

Backend changes should include tests. Prefer testing the real business logic with external
dependencies represented at their boundary rather than mocking internal behavior.

## Self-hosted WS Connect

The Node runtime serves local accounts and the Connect registry against a dedicated PostgreSQL
database. Set `WS_CONNECT_DATABASE_URL` in the process environment to an explicit PostgreSQL URL
with a host, database and username. Run commands from `infra/relay`.

### Upgrading an existing installation

An existing installation needs the complete migration ledger before the new relay
can accept traffic. With the Vault unprovisioned, it can resume ordinary Connect
traffic before switching to a restricted serving login or provisioning a Vault key.
Stage the new relay build alongside the running version.

#### Before stopping traffic

1. Back up the current relay and [verify the archive](../../docs/operations/backup-restore.md#verify-offline)
   using the existing working configuration. [Backup commands](../../docs/operations/backup-restore.md#schedule-backups)
2. Create the non-superuser maintenance login if needed. The SQL examples use
   `ws_connect` and `ws_connect_maintenance`.

#### Maintenance window

1. Stop the relay and hold ingress. Take a final [relay backup](../../docs/operations/backup-restore.md#schedule-backups)
   if needed, then switch the service to the new build.
2. If the previous owner was a superuser or the relay objects belong to another
   role, transfer ownership as a PostgreSQL administrator. Connect to the dedicated
   relay database and adapt these names to the installation.

   ```sql
   ALTER DATABASE ws_connect OWNER TO ws_connect_maintenance;
   ALTER SCHEMA drizzle OWNER TO ws_connect_maintenance;
   ALTER TABLE drizzle.__drizzle_migrations OWNER TO ws_connect_maintenance;

   SELECT format('ALTER TABLE %I.%I OWNER TO ws_connect_maintenance', schemaname, tablename)
   FROM pg_tables WHERE schemaname = 'public'
   \gexec

   SELECT 'ALTER SCHEMA public OWNER TO ws_connect_maintenance'
   FROM pg_namespace
   WHERE nspname = 'public' AND pg_get_userbyid(nspowner) <> 'pg_database_owner'
   \gexec
   ```

   The ledger table owns `drizzle.__drizzle_migrations_id_seq`, so changing the
   table owner also changes the sequence owner. Verify both belong to the
   maintenance role.

3. Set `WS_CONNECT_DATABASE_URL` to the maintenance login and run
   `vp run self-hosted:migrate` from the new build's `infra/relay`. If the service
   login does not own the database and relay objects, apply the
   [serving grants](#database-roles-and-startup) to that login after migration.
4. Start the relay with its service login and with `WS_CONNECT_VAULT_KEY_FILE`
   unset. Use `vp run self-hosted:serve` or the configured service launcher, check
   `GET /health`, and reopen ingress. If needed, use
   `vp run self-hosted:reset-admin-password -- "$admin_username" --password-stdin`
   with the service login and a private password input.
   [Administrator recovery](../../docs/operations/backup-restore.md#recover-a-forgotten-administrator-password)
5. Run `./scripts/ws-connect-backup.sh backup` with the scheduled backup
   configuration and verify the resulting archive with `./scripts/ws-connect-backup.sh verify`.
   [Backup arguments](../../docs/operations/backup-restore.md#schedule-backups) ·
   [Verification arguments](../../docs/operations/backup-restore.md#verify-offline)

When you are ready to turn on Vault, set up the [restricted serving login](#database-roles-and-startup)
and complete [first-key provisioning with independent escrow verification](../../docs/operations/backup-restore.md#provision-the-first-vault-key).
Provisioning leaves Vault disabled. Follow the [offline enable procedure](#enable-or-withdraw-vault)
when you are ready to publish the Vault API.

### Recover a quarantined database

Run the recovery commands with the quarantine maintenance login while serving
access is withheld. Independently verify each retained account owner and give
them a fresh password with `self-hosted:vault-recover-account` over stdin. Use
`self-hosted:vault-team-recover` for a verified roster repair, then preview and
confirm an inventory with `self-hosted:vault-reconcile`. Run
`self-hosted:vault-exit-recovery` to verify the receipt and retained ciphertext
before publishing the database in a separate cutover.
[Quarantine recovery procedure](../../docs/operations/backup-restore.md#reconcile-the-quarantined-relay)

### Database roles and startup

Run the migration using the non-superuser maintenance role that owns the database and relay objects.

```sh
vp run self-hosted:migrate
```

Before provisioning Vault, create a separate login for serving. It must lack ownership,
membership in the maintenance role, and `CREATE` privileges. For a dedicated database named
`ws_connect` and a serving role named `ws_connect_runtime`, apply these grants as the database
and object owner after migration.

```sql
REVOKE ALL ON DATABASE ws_connect FROM PUBLIC;
REVOKE CREATE ON SCHEMA public, drizzle FROM PUBLIC;
GRANT CONNECT ON DATABASE ws_connect TO ws_connect_runtime;
GRANT USAGE ON SCHEMA public, drizzle TO ws_connect_runtime;
GRANT SELECT ON drizzle.__drizzle_migrations TO ws_connect_runtime;
GRANT SELECT ON SEQUENCE drizzle.__drizzle_migrations_id_seq TO ws_connect_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ws_connect_runtime;
GRANT USAGE, SELECT ON SEQUENCE public.ws_vault_audit_events_event_id_seq TO ws_connect_runtime;
```

Check grants inherited from group roles as well. The serving login needs read-only access to
the migration sequence. It must lack `USAGE` and `UPDATE` on
`drizzle.__drizzle_migrations_id_seq` and `UPDATE` on
`public.ws_vault_audit_events_event_id_seq`. It must also lack table `MAINTAIN` and membership in PostgreSQL's `pg_maintain`, `pg_execute_server_program`,
`pg_read_server_files`, or `pg_write_server_files` roles. Set `WS_CONNECT_DATABASE_URL` to the
restricted serving login for Vault activation and verification and for serving a provisioned relay.
The administrator commands require a fully migrated database.
When a PostgreSQL URL supplies `sslrootcert`, `sslcert`, or `sslkey`, the relay CLI
requires TLS for `sslmode=prefer`, `sslmode=allow`, or omitted `sslmode`. These
settings have no plaintext fallback. Use `sslrootcert=system` to select the
Node trust store, including with `sslmode=verify-ca`.

`serve` requires the exact migration ledger in every mode. An unprovisioned relay
serves ordinary traffic with Vault routes absent. Leave `WS_CONNECT_VAULT_KEY_FILE`
unset or point it to an unused absolute path in a private, owned `0700` directory.
If the key file exists while the database is unprovisioned, keep ingress held and
resume activation with the exact staged pair. A relay started unprovisioned needs
a restart to use a provisioned Vault.

After [first-key provisioning](../../docs/operations/backup-restore.md#provision-the-first-vault-key),
configure the matching keyring in `WS_CONNECT_VAULT_KEY_FILE` and verify it before starting.

```sh
vp run self-hosted:vault-verify
vp run self-hosted:serve
```

Use `ready/disabled` for a provisioned Vault with ordinary WS Connect access.
`ready/exception` serves the explicitly enabled Vault through the approved TLS proxy.
The default listener is `127.0.0.1:8788`. Set `WS_CONNECT_HOST` or `WS_CONNECT_PORT` to change it.
Use an HTTPS origin for client connections outside loopback. Health is available at `GET /health`.

For an internet-facing deployment, keep the Node listener private and use an HTTPS reverse proxy
that buffers request bodies before forwarding and enforces header, body, and connection limits.
Login, activation, and new account administration bodies are limited to 4 KiB and must arrive at
Node within two seconds. Keep proxy limits for other routes compatible with their larger payloads.

The relay admits up to eight login requests per minute per TCP peer (an IPv4 address or IPv6
`/64`). Behind a reverse proxy, set `WS_CONNECT_TRUSTED_PROXY_IP` to the single IP address the relay
sees as its immediate peer. The proxy must overwrite `X-Real-IP` with the verified client IP on
every request. Restrict reachability so only that trusted proxy can connect from the configured
address. Invitation redemption and password completion each have their own budget with the same
limits. Without a trusted proxy setting, clients behind the same proxy share its budgets. Missing or
invalid `X-Real-IP` from the configured proxy also falls back to its peer address. The relay ignores
forwarding headers from all other peers.

Pipe one UTF-8 password line to `vp run self-hosted:bootstrap-admin -- <username> --password-stdin`.
Passwords require at least 12 Unicode characters and at most 256 UTF-8 bytes. Bootstrap creates
the first installation administrator and adds them as administrator of the initial team.
Installation administrators issue 48-hour invitations under `/v1/ws-connect/admin/invitations`
and hand each code to its recipient once. The recipient redeems it for ten minutes to set their
password. In `unprovisioned/disabled` and `ready/disabled`, reset invitations for enabled members
replace the password and revoke sessions on completion. Legacy administrator create and reset requests return
`409 invitation_required`.
Installation administrators can rename and close accounts and assign installation roles under
`/v1/ws-connect/admin/users`. Closing an account revokes its access, reserves its username and
retains its Private Library.

To reset a named administrator's password, pipe a new password to
`vp run self-hosted:reset-admin-password -- <username> --password-stdin`. This revokes the
selected account's sessions and invitations. Accounts can change their own passwords under
`/v1/ws-connect/auth/password`, which issues a replacement token and revokes the previous tokens.
Accounts can list active sessions at `GET /v1/ws-connect/auth/sessions`, sign out the current
session with `POST /v1/ws-connect/auth/logout` or revoke all with `POST /v1/ws-connect/auth/logout-all`.

When the relay advertises `sessionManagementV1`, users can also revoke one of their sessions
with `DELETE /v1/ws-connect/auth/sessions/:sessionId`. Installation administrators can use
`GET /v1/ws-connect/admin/users/:userId/sessions` to list an account's sessions, including
client-reported device labels. Treat these labels as hints. Earlier sessions may lack a label
or sign-in date. Use `DELETE` on that collection to revoke all or append `/:sessionId` to revoke
one. Deleting a missing or unrelated session returns the same 204 as a successful deletion.
A revocation records `account.logout` or `account.logout_all` with the actor, target account and
count in the installation audit log. Team roles confer no account administration rights.

Revoking sessions by any of these routes, by disabling or by closing an account ends relay access
and Team Host renewals at once. A Team Host session already issued stays valid on that host until
its lease expires, at most five minutes after the assertion was signed. A scoped lease also ends
by the authorizing relay session's original expiry. After relay-only revocation, an already-signed
scoped assertion can still be exchanged on the host during its 60-second redemption window while
the host approval and lease remain valid. Detaching the team's approval on the host rejects those
exchanges and revokes its sessions.

Personal environment sessions belong to the host and keep renewing after the relay session or
account that opened them ends. To end them, unenroll the environment on that host or revoke the
device under **Sharing & access**.

Installation administrators create, archive and restore teams. Team administrators manage their
team's name, roster and roles. An active team's administrators can list installation account
identities and availability with `GET /v1/ws-connect/teams/:teamId/accounts`. The relay requires an
enabled administrator for the installation and for each active team. Archiving a team revokes its
scoped host links, pending link challenges and grants and preserves its Library. To restore a
scoped link, get a fresh approval from the host administrator and issue new grants. The first team's
legacy anchor enrollment can receive new grants after restoration under the existing workflow.
The API paths and schemas are in the
[WS Connect contract](../../packages/contracts/src/wsConnectAuth.ts) and the
[Team Host relay contract](../../packages/contracts/src/teamHostRelay.ts).

Installation administrators can read the retained action record at `GET /v1/ws-connect/admin/audit`.
Administrators of an active team can read that team's record at `GET /v1/ws-connect/teams/:teamId/audit`.
The record expires after 365 days. Relay startup and successful sign-ins remove expired rows in
batches. See the [action record contract](../../packages/contracts/src/wsConnectAudit.ts).

Enter the relay's HTTPS origin under **Settings → Connections → Connect** in the web, desktop,
or mobile client. Operators can also supply a default using `T3CODE_WS_CONNECT_URL`.
[Configure WS Connect clients](../../docs/operations/connect-setup.md#self-hosted-ws-connect-clients)

Each account gets a private Library. Members of the active first team can share its Library
through the original Team Library route.

For direct team server access, set `WS_CONNECT_TEAM_HOST_ISSUER` to the relay's canonical
HTTPS origin and `WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE` to the absolute path of an
owner-only PKCS#8 Ed25519 private key file. Keep the signing key stable across restarts.
Each shared host also needs an approved HTTPS origin reachable by its members, with WebSocket
upgrades forwarded to T3. Members exchange relay assertions directly on that host.
[Share a server in Connect](../../docs/user/remote-access.md#share-a-server-in-connect)

The same two settings let any active account enroll its own environments and sign in to them from
its other devices, without a team. The paths and schemas are in the
[personal host relay contract](../../packages/contracts/src/personalHostRelay.ts).

### Vault HTTP boundary

Provisioning and a keyed recovery exit leave Vault in `ready/disabled`. A keyless
recovery exit leaves it in `unprovisioned/disabled` and ordinary traffic can resume
after publication. In both modes the Vault prefix returns an empty, no-store 404.

Keep the backend listener reachable only by the approved TLS proxy. Set
`WS_CONNECT_TRUSTED_PROXY_IP` to the proxy's actual TCP peer address. Configure
the proxy to strip client-supplied forwarding headers and send exactly one
`X-Forwarded-Proto: https` header. Set `WS_CONNECT_VAULT_ALLOWED_ORIGINS` to
comma-separated canonical HTTPS origins for approved browsers. Native requests
may omit Origin under the same proxy check. Set
`WS_CONNECT_VAULT_INSTALLED_APP_ORIGIN` to `kl42code://app` for kl42 Code or
`t3code://app` for T3 Code only if you approved the
installed app. Regular backups include the HTTPS origin list. Reapprove the
installed app setting when restoring.

### Enable or withdraw Vault

1. Qualify the exact relay and Vault client versions, the HTTPS proxy and
   approved origins. Verify Teams and Audit, the current encrypted database
   backup and the separately held matching key escrow.
2. Hold ingress, stop the relay and revoke the serving role's effective
   PostgreSQL `CONNECT`. Use the explicit database URL for the dedicated
   non-superuser maintenance owner. Revoke inherited and PUBLIC access and
   close other database connections. Keep the matching keyring available for
   either command. Enable also requires the approved proxy configuration.
3. From `infra/relay`, enable the live-bearer exception with a named operator.

   ```sh
   vp run self-hosted:vault-enable-exception -- --operator "$operator_label"
   ```

   This revokes everyone’s relay sessions and removes pending reset codes and
   tickets. With ingress still held, independently verify each Vault account
   owner and set a fresh owner-held password through
   `self-hosted:vault-recover-account` with confidential stdin and the operator
   label. Owners sign in again after publication. A current admitted bearer
   can reveal within its scope until it expires or is revoked.

4. Restore the restricted serving login, verify the key with
   `vp run self-hosted:vault-verify` and start the relay. Verify `vaultV1: true`
   on `GET /v1/ws-connect/capabilities` through the approved HTTPS proxy before
   reopening ingress.

While Vault is enabled, use independently verified local account recovery for
forgotten member passwords and `self-hosted:vault-team-recover` for verified
Team roster recovery. Hold ingress and use the same offline database access as
for enable. Team admins can still use the ordinary roster editor.

To withdraw Vault, repeat the offline database procedure and run the following
command with the same matching keyring. Withdrawal can run with the proxy
and origin settings unset.

```sh
vp run self-hosted:vault-disable -- --operator "$operator_label"
```

Users sign in again to use ordinary WS Connect. The database retains encrypted
items and audit. To enable again, repeat the enable procedure and independently
verify every owner again. If the keyring is lost in `ready/exception`, both
startup and withdrawal refuse, so use the [restore fence and recovery](../../docs/operations/backup-restore.md#reconcile-the-quarantined-relay).

### Backup and restore

For backup, `psql` and `pg_dump` must match the server's PostgreSQL major version.
For restore, `psql` and `pg_restore` must match the target server's major version.

Use the [WS backup and restore runbook](../../docs/operations/backup-restore.md#ws-connect-relay)
to schedule encrypted backups, restore a relay, or reset its administrator password.

## Hosted Worker deployment

The relay deploys with the Alchemy CLI (`vp run --filter t3code-relay deploy` is `alchemy deploy`
in this directory):

```sh
vp run --filter t3code-relay deploy
```

The stack provisions the Cloudflare Worker and queues, managed endpoint resources, database
connectivity, and relay tracing resources. Copy [`infra/relay/.env.example`](./.env.example) to
`infra/relay/.env` and fill in the deployment-specific values before deploying. Alchemy loads that
file from the relay directory. Runtime secrets include Clerk, APNs, and optional FCM credentials. Set
`APNS_ENABLED=false` for an Android-only development deployment without Apple credentials. Production adopts
the configured API and tunnel DNS zones as retained Cloudflare resources. Personal stages reference
the production-owned zones.

The `prod` Alchemy stage owns the retained PlanetScale database and is the shared hosted relay for
stable and nightly clients. Every other stage references that database and provisions an isolated
PlanetScale branch and runtime role for local development, so deploy `prod` before creating
developer stages:

```sh
vp run --filter t3code-relay deploy -- --stage prod
vp run --filter t3code-relay deploy -- --env-file .env.local
```

Alchemy defaults personal deployments to the `dev_$USER` stage. Relay custom domains apply the same
DNS-safe sanitization as Alchemy physical resource names, so `prod` uses
`relay.<RELAY_API_ZONE_NAME>` and `dev_julius` uses
`relay-dev-julius.<RELAY_API_ZONE_NAME>`. Managed environment endpoints are provisioned below
`RELAY_TUNNEL_ZONE_NAME`, which may be a different Cloudflare zone. Production tunnel hostnames use
`prod-<digest>.<RELAY_TUNNEL_ZONE_NAME>`; personal stages use
`<stage>-<digest>.<RELAY_TUNNEL_ZONE_NAME>`. `RELAY_DOMAIN` remains available as an explicit API
domain override.

The stack's `PublishClientConfig` action ([`src/clientConfig.ts`](./src/clientConfig.ts)) writes the
deployed relay URL and tracing configuration into the repository-root `.env`, so subsequent source
builds point at the relay that was just deployed without copying values manually. It runs only when
one of those outputs changed, and `T3CODE_RELAY_CLIENT_CONFIG_ENV` redirects it to another file.

### Deployment CI

The relay is versioned separately from client releases. Upstream relay deployment workflows
(`deploy-relay.yml`, `relay-preview.yml`) are omitted from this repository; deploy self-hosted or
Alchemy stages locally or through private automation. Developers can deploy personal non-production
stages locally with any stage name other than `prod`.

The repository must define these Actions variables shared by relay deployments:

- `CLOUDFLARE_ACCOUNT_ID`
- `PLANETSCALE_ORGANIZATION`
- `AXIOM_ORG_ID`

The repository must define these Actions secrets shared by relay deployments:

- `CLOUDFLARE_API_TOKEN`
- `PLANETSCALE_API_TOKEN_ID`
- `PLANETSCALE_API_TOKEN`
- `AXIOM_TOKEN`

The `production` GitHub environment must define these Actions variables:

- `RELAY_API_ZONE_NAME`
- `RELAY_TUNNEL_ZONE_NAME`
- `RELAY_DOMAIN` if overriding the derived production relay domain
- `RELAY_ALERT_NOTIFIER_ID`, the Axiom notifier that relay alerts page. Without it the deployment
  creates no monitors or health dashboard. See
  [Relay alerts](../../docs/operations/relay-observability.md#alerts).
- `RELAY_WARNING_NOTIFIER_ID`, optional, the Axiom notifier for relay warnings
- `CLERK_PUBLISHABLE_KEY`
- `CLERK_JWT_AUDIENCE`
- `CLERK_JWT_TEMPLATE`
- `RELAY_REGISTRY_ENABLED`, optional. Defaults to `false`. Set it to `true` to serve the
  account-scoped Connect registry after applying the registry migrations under
  `migrations/postgres`. Clients use the existing relay URL and Clerk configuration.
- `APNS_ENVIRONMENT`
- `APNS_TEAM_ID`
- `APNS_KEY_ID`
- `APNS_BUNDLE_ID`

The `production` GitHub environment must define these Actions secrets:

- `CLERK_SECRET_KEY`
- `APNS_PRIVATE_KEY`
- `FCM_SERVICE_ACCOUNT` when Android push is enabled
- `T3CHAT_LINK_SECRET`, optional, shared with T3 Chat's `T3CODE_LINK_SECRET`. Without it the
  T3 Chat account link is off. Local and preview stages can set `T3CHAT_URL` to point
  at another T3 Chat deployment; production uses `https://t3.chat`.

The account-scoped repository credentials are consumed by Alchemy while provisioning relay stages; they
are not bound into the relay Worker. The production deployment uses an Axiom personal access token,
so `AXIOM_ORG_ID` must accompany `AXIOM_TOKEN`. The release workflow reads the production relay's
derived public URL and Clerk publishable key from the same environment for downstream desktop, CLI,
and hosted web builds.

See:

- [T3 Connect setup](../../docs/operations/connect-setup.md) for Clerk keys, JWT templates, and sign-up restrictions.
- [Relay Observability](../../docs/operations/relay-observability.md) for deployment tracing and diagnostics.
- [T3 Connect architecture](../../docs/internals/t3-connect.md) for environment linking and trust boundaries.
