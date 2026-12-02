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

Plan a maintenance window before replacing a running relay. Existing installations must
complete migration and first-key provisioning before the new relay can accept traffic.

1. Back up the current relay, stop it, and hold ingress. Run the explicit migration below
   before starting the new relay. The old Teams/Audit ledger is too early for this build.
2. Run any needed administrator bootstrap or password reset after migration. Both commands
   require the complete ledger and leave DDL to the migration command.
3. For migration, set `WS_CONNECT_DATABASE_URL` to the non-superuser maintenance owner of
   the database and its relay objects. Transfer ownership first if the old login is a
   superuser or the relay objects belong to another role.
4. Create a separate serving login with the grants below, then point the service's
   `WS_CONNECT_DATABASE_URL` at that login. The maintenance owner will be refused at startup.
5. Set `WS_CONNECT_VAULT_KEY_FILE`. Prepare the first key, get the custodian's independent
   escrow verification, and activate it. Run `self-hosted:vault-verify` before restarting
   the relay and reopening ingress. Startup refuses an unprovisioned Vault.
6. Run a scheduled backup with the new serving login and verify the resulting archive.
   Include the read-only migration sequence grant below so `pg_dump` can read its position.

### Database roles and startup

Run the migration using the non-superuser maintenance role that owns the database and relay objects.

```sh
vp run self-hosted:migrate
```

Use a separate login for serving. It must lack ownership, membership in the maintenance role,
and `CREATE` privileges. For a dedicated database named `ws_connect` and a serving role named
`ws_connect_runtime`, apply these grants as the database and object owner after migration.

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
the migration sequence. It must lack sequence `USAGE` and `UPDATE`, table `MAINTAIN`,
and membership in PostgreSQL's `pg_maintain`, `pg_execute_server_program`,
`pg_read_server_files`, or `pg_write_server_files` roles. Use `WS_CONNECT_DATABASE_URL` for the serving
login when bootstrapping or resetting an administrator, provisioning Vault, verifying the key,
or serving. The administrator commands require a fully migrated database.

Set `WS_CONNECT_VAULT_KEY_FILE` to the absolute path where the relay OS user will keep the
Vault keyring. Follow the [first-key escrow procedure](../../docs/operations/backup-restore.md#provision-the-first-vault-key)
before starting the relay.

```sh
vp run self-hosted:vault-verify
vp run self-hosted:serve
```

Serving requires the exact migration ledger and a verified Vault keyring in `ready/disabled`.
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
password. Reset invitations for enabled members replace the password and revoke sessions on
completion. Legacy administrator create and reset requests return `409 invitation_required`.
Installation administrators can rename and close accounts and assign installation roles under
`/v1/ws-connect/admin/users`. Closing an account revokes its access, reserves its username and
retains its Private Library.

To recover a named administrator, pipe a new password to
`vp run self-hosted:reset-admin-password -- <username> --password-stdin`. This revokes the
selected account's sessions. Accounts can change their own passwords under
`/v1/ws-connect/auth/password`, which issues a replacement token and revokes the previous tokens.
Accounts can list active sessions at `/v1/ws-connect/auth/sessions` and revoke them all with
`POST /v1/ws-connect/auth/logout-all`.
Revoking sessions by any of these routes, by disabling or by closing an account ends relay access
and Team Host renewals at once. A Team Host session already issued stays valid on that host until
its lease expires, at most five minutes after the assertion was signed. A scoped lease also ends
by the authorizing relay session's original expiry. After relay-only revocation, an already-signed
scoped assertion can still be exchanged on the host during its 60-second redemption window while
the host approval and lease remain valid. Detaching the team's approval on the host rejects those
exchanges and revokes its sessions.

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

Enter the relay's HTTPS origin under **Settings → Connections → WS Connect** in the web, desktop,
or mobile client. Operators can also supply a default using `T3CODE_WS_CONNECT_URL`.
[Configure WS Connect clients](../../docs/operations/connect-setup.md#self-hosted-ws-connect-clients)

Each account gets a private Library. Members of the active first team can share its Library
through the original Team Library route.

For direct team server access, set `WS_CONNECT_TEAM_HOST_ISSUER` to the relay's canonical
HTTPS origin and `WS_CONNECT_TEAM_HOST_SIGNING_KEY_FILE` to the absolute path of an
owner-only PKCS#8 Ed25519 private key file. Keep the signing key stable across restarts.
Each shared host also needs an approved HTTPS origin reachable by its members, with WebSocket
upgrades forwarded to T3. Members exchange relay assertions directly on that host.
[Share a server in WS Connect](../../docs/user/remote-access.md#share-a-server-in-ws-connect)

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

The relay is versioned separately from client releases. `.github/workflows/deploy-relay.yml` deploys
the shared Alchemy `prod` stage on every push to `main`. Stable and nightly release builds both
resolve their static public config from the same
`production` GitHub environment. Labeling a same-repository PR `relay:preview` deploys a `pr-<number>`
stage, and the cleanup workflow tears it down; see
[`relay-preview.yml`](../../.github/workflows/relay-preview.yml). Developers can
deploy personal non-production stages locally with any stage name other than `prod`.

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
