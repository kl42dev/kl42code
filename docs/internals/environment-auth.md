# Environment authentication

The environment issues its own sessions and enforces their capabilities. Cloud
identity and relay credentials belong to a separate trust boundary, described in
[T3 Connect](./t3-connect.md). A relay token is never an environment login.

## Authority survives transport changes

Pairing delegates a set of scopes. Exchanging a bootstrap credential can narrow
that grant but cannot widen it. The default grant includes access and relay
management: `terminal:operate` is a shell as the server's user and
`orchestration:operate` can start a full-access agent, and either can mint a
session with every scope through `t3 auth session issue`, so withholding
management from the default would not be a boundary. A narrower client gets
explicit scopes. Client labels and device metadata have no authorization role.

`access:write` hands out what the session holds and revokes anything. Every
route that returns a credential to the caller requires `access:write` and every
scope that credential carries: a pairing link, an MCP sign-in approval, a link
code from a linked environment, and a guest link, which reads a thread. Revoking
is not capped by the caller's scopes. Admitting a T3 Connect device is not
delegation; see [T3 Connect](./t3-connect.md).

The access read model contains pairing metadata, never recoverable pairing
secrets. Only the creation response returns the raw credential. Otherwise read
access to the connections list would become a way to acquire another client's
authority.

Browser cookies, bearer tokens, and DPoP tokens adapt the same scoped session
model. DPoP binds a token to a client's proof key; an invalid proof must fail
rather than fall back to bearer authentication. The OAuth token-exchange
vocabulary gives these grants a familiar meaning.

A device that exchanges a plain pairing link with a DPoP proof gets a one-hour
token on a session that renews: presenting the token, even expired, with a
proof from the same key moves the session's expiry 30 days out and returns a
fresh token for the same session. The session itself must still be unexpired
and unrevoked, so a device idle past the window pairs again. Renewal stays in place rather than issuing a
successor, so live sockets keep their session, Sharing & access shows one row
per device for its whole renewal window, and one revoke ends it. A
[personal environment](#personal-environments) sign-in renews the same way.
T3 Connect, CLI and desktop sessions never renew, so unlinking Connect or
rotating their credential still cuts a device off.

A [peer link](remote.md#peer-links) uses the session row's deadline for its
stable bearer. Ordinary peer calls can renew an active row to 30 days, at most
once a day. The private composer Stop and receipt routes verify the signed
bearer and live row without renewal. Other MCP clients keep the fixed
30 days their token carries.

### Direct team access

A host administrator can enroll one environment with a self-hosted WS Connect relay. The host pins
the relay signing key and the client's HTTPS origins. The relay signs a single-use assertion for an
explicit member grant and the member's DPoP key. The host exchanges it for an environment session
with a fixed lease of at most five minutes. A fresh lease requires a fresh grant decision at the
relay. Removing the enrollment on the host revokes its sessions locally.

Additional teams on the same enrollment require explicit host-administrator approval of a short-lived
relay challenge binding the enrollment, named team, ceiling (within the enrollment ceiling), and a
one-use approval id. Extra links use a distinct v2 assertion type checked against the local approval
id and ceiling, while older hosts keep accepting v1 anchor-team assertions and reject v2. Every
linked team sees the same threads on that environment. Each link has its own grants and a new
approval clears those grants. Detaching on the relay stops issuance for that team. A signed
assertion can still be exchanged during its 60-second redemption window while the host approval
and lease remain valid. A scoped lease ends within five minutes and by the relay session's
original expiry. Detaching on the host rejects those exchanges, revokes that team's sessions
locally and keeps its approval id non-replayable.

Full access requires explicit host consent for the enrollment and each additional team. Existing
shares stay paused until approved. Only the `trusted-operator` wire value grants access. Viewer
grants cannot start sessions. Renewal for the same device and share keeps the connection open.

Trust members with the T3 process account's OS privileges. They can run agents, use terminals and
sign providers in or out. The session itself cannot administer access, relay settings or host
maintenance, but code running as the OS account can acquire lasting access. Revocation closes the
connection and stops active transfers. Committed agent work continues.

### Personal environments

An account on a self-hosted WS Connect relay can enroll its own environments without a team. The
relay signs an assertion only for the account that owns the enrollment, so installation
administrators cannot reach another person's environment. The host pins the owner's account, the
relay's signing key and the client origins, and a caller can enroll only while holding every scope
the owner's devices will get.

This grant is the owner's own device sign-in, so it yields a full renewing session instead of a
team lease. That has two consequences:

- The relay decides only who can sign in. Closing the account or disabling the enrollment there
  does not end sessions the host has already issued. Unenrolling on the host does, and Sharing &
  access still revokes one device.
- The same owner can enroll again through the same relay to change origins. The host moves the
  existing sessions to the new enrollment, so a later unenroll still ends all of them. Another
  account, relay or relay signing key needs an unenroll first.

Each challenge carries the relay's revision for that owner and environment, and the host accepts a
replacement only with a higher one. Without it, a request delayed in transit could put back an
enrollment the relay has already discarded. An unenroll that names a replaced enrollment is refused
too, because reporting success would leave the current one and its sessions in place.

A removal ends the reviewed enrollment on the host first, so its sessions never outlive the account
entry. The exception is an unfinished replacement the host already switched to. Another device can
still complete it, and only the relay can order that against the removal, so the client cancels it
on the relay at its revision before the host unenrolls it.

Origins can be plain HTTP on private and mesh networks, where a TLS certificate is often not
available. DPoP binds the token to the device but does not hide traffic, so public HTTP origins are
refused.

Team and personal enrollments use separate tables, token types and replay records, and one machine
can hold both.

### Guest links are not sessions

A [guest link](../user/guest-links.md) gives one browser read access to one
thread and a way to propose messages. Its tokens are HMACs of the thread and
share id under a server key ([GuestShareService](../../apps/server/src/guest/GuestShareService.ts)),
so nothing secret is stored. The share in the thread projection is the only
state: replacing, closing, or archiving it revokes every token, and the
orchestrator's serial commands make redeeming and sending happen once. Guest
tokens never enter `SessionStore`, so no RPC, WebSocket, or MCP path can accept
one. Guest routes also require T3 Connect to still serve the link's hostname;
the request's Host header is not checked, because a LAN client can forge it.

### MCP clients are a separate audience

Agents T3 Code did not launch sign in to `/mcp` through a narrow OAuth
authorization-code server ([McpOAuth](../../apps/server/src/auth/McpOAuth.ts)).
It accepts loopback redirect URIs for agents on the user's machine and any
HTTPS redirect for hosted agents (ChatGPT, bots). An HTTPS redirect means a
link someone else sends the owner can deliver access to that someone, so the
approval page names the host access goes to and approving stays the owner's
call. Every client is public and proves itself with PKCE; a client that asks
for a secret is registered without one. Client registration is stateless, so an unauthenticated caller cannot grow server
state. Approval spends a one-time pairing code, or uses a browser session with
`access:write`; proof-bound T3 Connect codes are refused without being spent.

The user grants either read-only access or a runtime-mode ceiling, not a
scope list: MCP tools are all orchestration, and `orchestration:operate`
alone would let an agent start a thread in full access and act through it.
The result is an ordinary session with subject `mcp-client`. A read-only
grant holds `orchestration:read` alone. On `/mcp` it passes only tools
declared as reads in [McpToolAccess](../../apps/server/src/mcp/McpToolAccess.ts),
where every tool must declare who may call it to compile. Any other grant adds
`orchestration:operate` and a signed ceiling. Ordinary MCP sessions reach
`/mcp`. The signed peer link audience can also use the private thread read
routes, the client pairing below, and the gated composer Stop receiver.
The receiver checks the link's current scopes, expiry and revocation with the
SQLite writer. The write is scoped to the exact linked child's admission
within the token, request and policy ceilings. Receipt lookup also checks
live read authority and the stored disclosure ceiling. The broader client
HTTP and WebSocket surfaces reject the MCP subject. Enforcement lives in
[linkThreadHttp](../../apps/server/src/peer/linkThreadHttp.ts),
[PeerComposerStopReceiver](../../apps/server/src/peer/PeerComposerStopReceiver.ts)
and [threadAccess](../../apps/server/src/mcp/threadAccess.ts).

These clients have no calling thread, so `/mcp` does not offer them tools that
act as one, such as `request_secret` or `delegate_task`. Hiding is only
discovery: the handlers still refuse such a call with
`thread_credential_required`. A secret card belongs to a thread's run, so an
outside agent that needs a secret starts a thread and lets that agent ask.

A full-access [peer link](../../apps/server/src/peer/PeerClientPairing.ts) may
mint a one-time pairing for a client of the environment that holds it. Its
agents already run as this machine's user and could run `t3 auth pairing create`,
so this adds no authority; a narrower link would gain some, so it is refused
here, on the linked side, whatever the linking side sent. The pairing carries
the client's scopes on the linking environment intersected with a normal
pairing's. A person starts it: the linking environment exposes it as a WebSocket
RPC behind `access:write`, and the linked side as an HTTP route that accepts only
a link's session. It is not an MCP tool, because a tool is reachable by whatever
holds a thread credential, and hiding one from tool listings is only discovery.
The same route mints a code that links another environment at a chosen access
level, and the linking side's RPC requires the caller to hold that level's scopes.

Issuer and resource URLs come from the request's Host and
`X-Forwarded-Proto`, so one server answers over loopback, Tailscale Serve and a
T3 Connect tunnel. A proxy that rewrites Host or drops the protocol header
breaks sign-in.

Bearer and DPoP clients obtain short-lived WebSocket tickets through authenticated
HTTP so long-lived tokens stay out of socket URLs. A ticket names the route it
opens: the RPC socket, or the media routes (device hub, preview stream), which
share one ticket across `<img>`, `EventSource` and several sockets. A DPoP
client's RPC ticket is bound to its proof key and the upgrade carries a fresh
proof in the `dpop` query parameter, since a WebSocket cannot set headers; a
ticket captured on a plain HTTP LAN route is useless without the key, and the
proof's `jti` is consumed like any other. Media tickets stay bearer because each
media request would need its own proof. Clients that predate this mint unbound
tickets that open either route. Browser sessions can authenticate the upgrade
with their cookie. A successful handshake grants no
extra authority: [every RPC declares a required
scope](../../apps/server/src/auth/RpcAuthorization.ts), and the WebSocket RPC
group's `RpcScopeAuthorization` middleware checks it before any handler runs.

A request that names a secret for the server to read needs `providers:manage` on
top of its method's scope, whether the reference is saved in settings or used
once, as in a secret request answered with a reference. Typed values need only
the method's scope. Clients hide the secret provider picker from sessions
without it.

Scope changes must not prevent older clients from connecting. Token exchange
intersects recognized requests with the pairing grant; retired and unknown names
are dropped. A request with no granted scopes fails before consuming the link.
Stored credentials are never expanded when scopes split.

Auth responses keep `scopes` within the original wire vocabulary and include
`permissions` for the exact grant. New clients use `permissions` when present,
even if empty. Older servers omit it, so clients use legacy parent checks for
features those servers already support. These client checks never change server
authorization. Permission errors likewise retain a legacy `requiredScope` and
add the exact `requiredPermission`, so a denied RPC stays decodable by old clients.
Unknown response permissions are ignored; grant inputs stay strict.

Desktop restarts forget the previous local bearer token, so its reusable
bootstrap grant replaces earlier sessions for the same subject and method.
Revocation and insertion share a [database
transaction](../../apps/server/src/persistence/AuthSessions.ts); a failed
replacement must leave the old credential usable. Pairing and browser sessions
do not follow this replacement rule.

### Reusable dev credential

Web development environments can accept one `T3CODE_DEV_AUTH_TOKEN` across
worktrees and ports on one hostname. The token and startup URLs that contain it
grant administrative access. Desktop and non-development servers ignore it. See
the [development runbook](../operations/development.md#reusable-dev-credential)
for setup.

Each environment hashes the value and seeds its own database record at startup.
Environments do not share SQLite data, signing keys, environment IDs, session
records, pairing grants, or revocation state. Local revocation persists after
restart and does not affect another worktree. Removing or rotating the value
and restarting invalidates the old credential and its WebSocket tickets.

Normal credentials keep precedence. A rejected normal credential never falls
back to the reusable credential. OAuth exchanges create ordinary local bearer
or DPoP children with normal expiry and revocation. The reusable cookie expires
after 30 days.

## The environment is the filesystem boundary

Projects are organizational boundaries, not filesystem sandboxes.
`filesystem:read` permits reading files the server account can read, including
absolute paths outside a project. This lets clients display artifacts that an
agent writes in a temporary directory. Relative paths and writes still follow
the [workspace path rules](../../apps/server/src/workspace/WorkspaceFileSystem.ts).

Signed asset URLs are bearer credentials. A URL for media on the host grants
access to one canonical file and its device/inode identity, not its containing directory.
[Asset access](../../apps/server/src/assets/AssetAccess.ts) rechecks the opened
file's identity when serving it, so atomic replacement requires a new URL while
editing the same file in place does not. An HTML file authorized this way cannot
load sibling assets; directory-scoped workspace previews are a separate grant.
Clients should share the authored file reference so they do not disclose the
temporary URL's credential. `filesystem:read` is checked when the URL is minted,
not when it is served: a URL issued before the grant was revoked keeps working
until it expires, and it is not bound to the session that minted it.

Host videos can change in place. Their [HTTP
responses](../../apps/server/src/http.ts) omit cache validators because file
metadata cannot prove byte-for-byte identity for `If-Range`. Adding weak
validators would turn native-player seeks into full downloads.
