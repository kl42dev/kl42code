# Security

Report vulnerabilities to [security@t3.codes](mailto:security@t3.codes). The
[security policy](.github/SECURITY.md) covers disclosure and safe harbor.

The rest of this file is for agents and maintainers auditing T3 Code or triaging
a report. It says who is trusted with what, which boundaries a real finding
crosses, and what is intended. The reasoning behind each boundary lives in
[environment auth](docs/internals/environment-auth.md),
[T3 Connect](docs/internals/t3-connect.md), and
[remote environments](docs/internals/remote.md). Read those before you report a
finding in their area.

## The model in one paragraph

An environment is a T3 server running as an OS user. It is not a sandbox: it
runs agents and terminals with that user's privileges, on purpose. Clients get
authority by pairing, which issues a scoped session. A full-scope session is
equivalent to a shell as the server's user, because `terminal:operate` opens a
PTY and `orchestration:operate` can start a full-access agent. Security work
here is about who can get a session, what each kind of session can reach, and
whether revocation and ceilings hold. It is not about what a full session can do
once it has one.

## Principals

| Principal                                                                                        | How it gets in                                                                  | What it may do                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Anyone who reaches the port                                                                      | Network                                                                         | Read the environment descriptor, pair with a valid one-time credential, run OAuth flows. Nothing else.                                                                                                                                           |
| Full-scope client (desktop, paired browser or phone, `t3 auth session issue`, T3 Connect device) | Pairing, token exchange, Connect mint                                           | Everything the server's OS user can do. This is the default grant.                                                                                                                                                                               |
| Narrow client                                                                                    | Pairing link with explicit scopes                                               | Only the RPCs and routes its scopes allow. Can never widen its own grant.                                                                                                                                                                        |
| MCP client (outside agent, subject `mcp-client`)                                                 | OAuth on `/mcp`                                                                 | Only `/mcp`, within a read-only grant or a runtime-mode ceiling. Every other route rejects it.                                                                                                                                                   |
| Linked environment (peer link)                                                                   | OAuth client `t3code-peer-link`                                                 | Work it starts carries an immutable `linkOrigin` and stays within the pairing grant. The gated composer Stop route can cancel its own proven queue entry or unclaimed first start.                                                               |
| Agent run by T3                                                                                  | Thread's runtime mode and thread credential                                     | Within its runtime mode, managed policy, and the MCP access declared per tool.                                                                                                                                                                   |
| Workspace-confined agent                                                                         | Restricted agent turn or workspace-scoped file/asset/skill/preview/diff request | Only non-protected paths permitted by its workspace or surface rules; never server-internal protected storage directly, via symlinks, or by racing a path it controls between check and open. Enforced by canonical name, not hard-link aliases. |
| Guest link                                                                                       | HMAC token for one share                                                        | Read one thread and propose messages. Never a session; no RPC, WebSocket, or MCP path accepts it.                                                                                                                                                |
| Signed asset URL                                                                                 | Minted with `filesystem:read`                                                   | One file, by device and inode identity, until it expires.                                                                                                                                                                                        |
| T3 Connect relay                                                                                 | Environment link                                                                | Trusted broker for mint requests. It never sees environment session tokens. With `requireConnectDeviceApproval` on, a new device key also needs approval from someone with `access:write`.                                                       |
| Managed policy                                                                                   | Admin-deployed file, read at startup                                            | Ceilings and locks the server enforces for every client.                                                                                                                                                                                         |
| Preview pages, HTML renders, file previews, agent output                                         | Rendered by clients                                                             | Untrusted content. It must never run script in the app's origin or reach Electron IPC or Node.                                                                                                                                                   |

Direct Team Host sessions require the owner's confirmation of Full access for
each share. All linked teams can see the same threads. Members can run agents
and terminals as the host's OS user and change provider logins for everyone.
Device and sharing administration, relay trust, updates and restarts require
owner scopes in the app. A shell on that account already confers equivalent
authority. Only share with people you trust with the host account.
Removing relay access stops fresh assertions. Sessions and their signed URLs
lose access when the lease expires within five minutes. Detaching on the host
also revokes that team's existing sessions.

Guarded composer Stop requires a live operate grant at acceptance and again
before issue. Its feedback belongs to the session that pressed Stop.
The receiving peer's private routes bind a single captured run to an authorized
parent and child on the same link. A reply must pass the version, request key,
outcome, size and time checks before it can confirm cancellation.

## A real finding crosses one of these

1. **No credential → session.** Any route or socket that grants access without
   a valid credential, or a pairing credential that can be redeemed twice.
2. **Scope escalation.** An RPC, HTTP route, or MCP tool that runs without the
   scope it declares; pairing or token exchange that widens a grant; an
   `mcp-client` session reaching a non-`/mcp` route; a read-only MCP grant
   calling a write tool.
3. **Mode or policy escalation.** An agent, MCP client, or peer link acting
   above its runtime-mode ceiling, `linkOrigin`, `T3-Mode-Limit`, or managed
   policy.
4. **Guest escape.** A guest token reading another thread, acting beyond
   proposing messages, or surviving a closed or replaced share.
5. **Revocation that doesn't take effect.** A revoked session, device key,
   pairing link, or peer link that still works. The exception is documented:
   signed asset URLs last until they expire.
6. **Credential exposure.** Tokens or secrets reaching logs, traces, telemetry,
   the relay, socket URLs (outside short-lived tickets), the access read model,
   or error messages. A token sent to an address that has not answered as the
   expected environment. A token paired over HTTPS starting to travel over plain
   HTTP.
7. **Impersonation and egress.** Another process or the relay impersonating an
   environment, or endpoint discovery, previews, or webhooks used to reach
   arbitrary hosts (SSRF).
8. **Client-side code execution.** Untrusted content running script in the web
   origin, the desktop renderer, or with access to preload or IPC.
9. **Filesystem writes escaping workspace path rules.** Reads are another
   matter: `filesystem:read` is intentionally the whole non-protected account.
10. **Protected server storage escape.** A workspace-confined agent or guarded
    T3 surface reading or writing server-internal protected storage (under
    `stateDir`: `secrets`, `secrets-v2`, `.secret-migrate`,
    `.secret-store-transition`, `secret-request-files`, `locks`,
    `.backup-restore`, `library/undo`, SQLite database/WAL/SHM/journal files,
    the `secret-store.lock` / `secret-store-write.lock` lock families including
    `-journal`/`-wal`/`-shm` and exact UUID initialization temporaries, and the
    `secret-store-layout.json` / `environment-restore-journal.json` journals and
    temp siblings; under `baseDir`: `private-keys` and `backup-rollback-*`; plus
    `/dev/fd` and Linux `/proc/self/fd`, `/proc/thread-self/fd`), whether
    directly, via symlinks, or by racing a workspace path between check and
    open. Known limits of this boundary:
    - **Names, case/normalization, and link aliases:** protection is enforced on
      canonical names and kernel no-follow descriptors (Darwin `O_NOFOLLOW_ANY`;
      Linux and Android `O_NOFOLLOW` with exact `/proc/self/fd/<fd>` read-back),
      with directory mutations and non-openable metadata/classification stats
      bound to held, proved parent descriptors. Guarded create, rename, and
      remove operations refuse to mutate directly inside `stateDir` or
      `baseDir`; every lazily created protected directory (`secrets`,
      `secret-request-files`, `locks`, `library/undo`, `backup-rollback-*`, and
      reserved Vault V3a directories) is verified through a single helper that
      requires owner-only permissions (`0700`, refusing existing group- or
      world-writable directories without tightening) and checks the canonical
      on-disk basename byte-for-byte against the expected ASCII name before
      adoption. On Darwin and Windows, protected-name matching applies a wide
      Unicode case fold (`NFC`, lowercase, uppercase, `NFC`, lowercase, with an
      ASCII fast path) so compatibility and multi-character case folds (such as
      `ſ`, `ﬆ`, `K`, and `ẞ`) as well as NFD and case variants are matched regardless
      of caller spelling; a case-variant sibling on a case-sensitive APFS volume
      is intentionally over-protected. Hard-link aliases to protected files
      require already being able to name and link them (the same-OS-user P3
      class) and are not scanned by inode. Ordinary hard-linked workspace files
      remain allowed; HTML page renders retain their single-link rule.
    - **Listing and search:** directory browse, listing, folder scans, and
      preview revision stats refuse protected roots as missing and omit
      protected child directories. Workspace path and content search check every
      result against the protected-path view before it leaves the index service;
      that result check is the guarantee regardless of `.gitignore` or `.ignore`
      rules. The native search index is used only while every protected root
      beneath the search root is ignored by the index's own rules (checked at
      creation and at every refresh); if a `.ignore` edit re-includes a
      protected tree after startup, the native index may hold that tree in
      memory until the next refresh, while nothing from it leaves the service
      because of the result check. When the native index is not used, name
      search falls back to a pruning walk that scores matches during traversal
      and reports truncation when capped, and content search falls back to Git
      grep with exclude pathspecs (or reports content search unavailable in a
      non-Git workspace, while returning an error if Git grep fails or times out
      in a Git repository).
    - **Git operations:** Git's own reads of a work tree are outside the
      descriptor proof (working-tree diff expansion uses it). When a protected
      root lies inside a registered work tree, review preview's temporary index,
      checkpoint staging, stage-all and selected-files commits (both
      `--pathspec-from-file` and argv forms in `prepareCommitContext` /
      `commit`), and commit-message staged patches pass Git exclude pathspecs
      for protected roots beneath that work tree.
    - **Windows and unsupported platforms:** Windows retains pathname and stat
      fallback checks and is not qualified for the POSIX no-follow descriptor or
      held-parent guarantees. Non-Windows platforms without a descriptor proof
      fail closed on checked opens.

## Intended, not vulnerabilities

- A full-scope token gives a shell. Leaking one is serious, but the bug is the
  leak, not the shell.
- The default grant includes `access:write`, so a full session can mint more
  pairing links and sessions. They appear in Sharing & access, and "revoke all
  others" removes them.
- `filesystem:read` reads non-protected paths the server's user can read,
  including paths outside projects, while still denying server-internal
  protected storage.
- Plain HTTP on a LAN or tailnet is the user's choice. `t3 serve` warns when it
  advertises a non-loopback HTTP address. The iOS app allows arbitrary loads so
  it can reach these addresses.
- `access-control-allow-origin: *` on the environment API. Auth is a bearer
  header, so the wildcard grants nothing a caller without a token lacks.
- An agent in full-access mode can do whatever the user can. Prompt injection
  that stays within the agent's mode is the provider's concern. One that lets
  it act above that mode is in scope (see 3).
- A compromised relay signing key can mint for linked environments. That is
  the stated trust assumption; device approval is the mitigation.
- `T3CODE_DEV_AUTH_TOKEN` and dev startup URLs are administrative by design and
  ignored outside development servers.
- An attacker already running code as the same OS user (capped at P3;
  checked descriptor opens defend against workspace-confined agents racing paths
  they control, not against arbitrary same-OS-user processes).

## Where enforcement lives

- Session issuance, pairing, token exchange: [`auth/http.ts`](apps/server/src/auth/http.ts), [`auth/EnvironmentAuth.ts`](apps/server/src/auth/EnvironmentAuth.ts), [`auth/dpop.ts`](apps/server/src/auth/dpop.ts)
- Per-RPC scopes: [`auth/RpcAuthorization.ts`](apps/server/src/auth/RpcAuthorization.ts). It also enforces the scopes [`clientRpcPermissions.ts`](packages/contracts/src/clientRpcPermissions.ts) declares for client UI.
- Guarded composer Stop and session-scoped feedback: [`RemoteComposerStopWorker.ts`](apps/server/src/orchestration-v2/RemoteComposerStopWorker.ts), [`RemoteComposerStopService.ts`](apps/server/src/orchestration-v2/RemoteComposerStopService.ts), and [`PeerComposerStopReceiver.ts`](apps/server/src/peer/PeerComposerStopReceiver.ts)
- MCP: [`auth/McpOAuth.ts`](apps/server/src/auth/McpOAuth.ts), [`mcp/McpToolAccess.ts`](apps/server/src/mcp/McpToolAccess.ts), [`mcp/threadAccess.ts`](apps/server/src/mcp/threadAccess.ts), [`mcp/linkOrigin.ts`](apps/server/src/mcp/linkOrigin.ts)
- Private peer Stop: [`peer/linkThreadHttp.ts`](apps/server/src/peer/linkThreadHttp.ts) and [`peer/PeerComposerStopReceiver.ts`](apps/server/src/peer/PeerComposerStopReceiver.ts). The write requires the live link's operate grant, original child ownership and admission proof in the same SQLite transaction as cancellation. A live read grant can recover only a receipt bound to that same session and current disclosure limits. Production leaves the route disabled.
- Guest links: [`guest/GuestShareService.ts`](apps/server/src/guest/GuestShareService.ts)
- Protected paths and checked descriptor opens: [`auth/serverInternalPaths.ts`](apps/server/src/auth/serverInternalPaths.ts) and [`assets/MediaFile.ts`](apps/server/src/assets/MediaFile.ts), applied across [`assets/AssetAccess.ts`](apps/server/src/assets/AssetAccess.ts), [`assets/WorkspacePreviewRevisions.ts`](apps/server/src/assets/WorkspacePreviewRevisions.ts), [`workspace/WorkspaceFileSystem.ts`](apps/server/src/workspace/WorkspaceFileSystem.ts), [`workspace/WorkspacePaths.ts`](apps/server/src/workspace/WorkspacePaths.ts), [`workspace/WorkspaceEntries.ts`](apps/server/src/workspace/WorkspaceEntries.ts), [`workspace/WorkspaceSearchIndex.ts`](apps/server/src/workspace/WorkspaceSearchIndex.ts), [`workspace/WorkspaceFolders.ts`](apps/server/src/workspace/WorkspaceFolders.ts), [`vcs/GitVcsDriverCore.ts`](apps/server/src/vcs/GitVcsDriverCore.ts), [`vcs/GitVcsDriver.ts`](apps/server/src/vcs/GitVcsDriver.ts), [`project/ProjectSetupService.ts`](apps/server/src/project/ProjectSetupService.ts), [`htmlRender/HtmlRender.ts`](apps/server/src/htmlRender/HtmlRender.ts), [`provider/ActivePrompts.ts`](apps/server/src/provider/ActivePrompts.ts), [`provider/SkillInventory.ts`](apps/server/src/provider/SkillInventory.ts), [`preview/ServerBrowser.ts`](apps/server/src/preview/ServerBrowser.ts), [`provider/acp/AntigravityClientFiles.ts`](apps/server/src/provider/acp/AntigravityClientFiles.ts), [`project/readRepositoryInstructions.ts`](apps/server/src/project/readRepositoryInstructions.ts), and [`skills/SkillMutationTarget.ts`](apps/server/src/skills/SkillMutationTarget.ts)
- Managed policy: [`apps/server/src/policy`](apps/server/src/policy)
- T3 Connect: [`cloud/CloudLink.ts`](apps/server/src/cloud/CloudLink.ts), [`EnvironmentConnector.ts`](infra/relay/src/environments/EnvironmentConnector.ts)
- Desktop preview isolation: [`preview/WebviewPreferences.ts`](apps/desktop/src/preview/WebviewPreferences.ts)

## Self-hosted WS Connect Vault

The relay ships with the Vault routes dormant. The gated human API uses the
separate WS Connect account bearer and checks current account admission and
Private ownership or Team membership in the action transaction. A current
Team admin can also purge archived items and read Team Vault audit. An
installation administrator's role grants access to installation Vault audit.

The relay handles clear fields in memory during writes and audited reveals.
PostgreSQL and its regular backup carry encrypted item envelopes. The relay
operator keeps keyring escrow separate from the database backup. The Vault
transport requires a trusted TLS proxy and checks browser origins. A reveal
returns the field after the audit commits. See the [relay operator guide](infra/relay/README.md#vault-http-boundary).

## How to audit and triage

- Name the precondition first. If a chain starts with "the attacker holds a
  full-scope token", it is a new vulnerability only if it widens that token's
  reach (2–3), outlives revocation (5), or shows how the token leaks (6).
- Check the reported commit against `main`. Reports often trail fixes.
- Prove a finding with a failing test at the lowest layer that shows it, as
  [Verifying](AGENTS.md#verifying) describes. Do not run a PoC against
  `~/.t3/userdata` or any live environment. Use a dev server on seeded data.
- Treat report attachments as untrusted. Extract them into an empty directory
  outside the worktree and read PoCs before running anything.
- Fix confirmed findings rather than filing them. Keep advisory details out of
  public PRs until the fix ships.
- When a boundary here changes, update this file and the internal doc that
  explains it in the same PR.
