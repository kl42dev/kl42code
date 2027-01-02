# WS changelog

Pre-cutover `900011.x` links refer to archived private WS repositories and may require access.

## 0.1.12-nightly.20261121.kl42-900012.4

Shared Desktop, Server, and iOS release on the same upstream baseline
`v0.1.12-nightly.20261121.5064` (series `900012`, revision `4`; iOS build `900012.4`), compared with
`0.1.12-nightly.20261121.kl42-900012.3` (`afd43eab54`) for Desktop and Server and
`0.1.12-nightly.20261121.kl42-900012.1` (`e4c238c824`) for iOS (no iOS `900012.3` build was
shipped).
[PR #98](https://github.com/kl42dev/kl42code/pull/98) ·
[PR #101](https://github.com/kl42dev/kl42code/pull/101) ·
[PR #102](https://github.com/kl42dev/kl42code/pull/102) ·
[PR #104](https://github.com/kl42dev/kl42code/pull/104) ·
[PR #105](https://github.com/kl42dev/kl42code/pull/105) ·
[PR #106](https://github.com/kl42dev/kl42code/pull/106) ·
[PR #107](https://github.com/kl42dev/kl42code/pull/107) ·
[PR #108](https://github.com/kl42dev/kl42code/pull/108) ·
[PR #109](https://github.com/kl42dev/kl42code/pull/109) ·
[PR #110](https://github.com/kl42dev/kl42code/pull/110) ·
[PR #111](https://github.com/kl42dev/kl42code/pull/111) ·
[PR #112](https://github.com/kl42dev/kl42code/pull/112) ·
[PR #113](https://github.com/kl42dev/kl42code/pull/113) ·
[PR #114](https://github.com/kl42dev/kl42code/pull/114) ·
[PR #115](https://github.com/kl42dev/kl42code/pull/115) ·
[PR #118](https://github.com/kl42dev/kl42code/pull/118) ·
[PR #119](https://github.com/kl42dev/kl42code/pull/119) ·
[PR #121](https://github.com/kl42dev/kl42code/pull/121) ·
[PR #122](https://github.com/kl42dev/kl42code/pull/122) ·
[PR #124](https://github.com/kl42dev/kl42code/pull/124) ·
[PR #128](https://github.com/kl42dev/kl42code/pull/128) ·
[PR #129](https://github.com/kl42dev/kl42code/pull/129) ·
[PR #131](https://github.com/kl42dev/kl42code/pull/131)

- **Shared environments, unified environment list & Personal/team switcher (`#98`, `#105`, `#106`,
  `#108`, `#111`, `#129`, `#131`)**: brings shared team environments into the ordinary sidebar,
  projects, search, and new-thread picker; merges local, personal Connect, and team environments
  into one list showing access and provider sign-in state; adds a Personal / team switcher in the
  thread list; lets owners share an environment with a team in one step with full access (SQLite
  migration `137`, `137_TeamHostFullAccess`); refreshes team lists immediately after sharing
  changes; and clears cached text and explains the page cleanly when access to a shared environment
  ends.
- **Orchestration roster, thread links & notes (`#101`, `#118`)**: adds thread notes, linked
  threads, an agents/delegated-work roster, and launch notices across server (SQLite migration
  `136`, `136_OrchestrationRosterAndLaunchNotices`), web, desktop, and mobile.
- **Issues per project & Work on issue (`#119`, `#122`)**: lets each project choose GitHub Issues or
  one of your Linear accounts as its main issue tracker (reporting clearly if the chosen tracker is
  removed rather than silently picking another); adds **Work on issue** on web, desktop, and mobile
  to start or continue a thread from an issue page with title, link, and description prefilled and
  linked when sent.
- **Access-mode safety & queued-message editing (`#121`, `#124`)**: verifies that every user message
  runs with the access mode shown when it was sent (refusing silent escalation if another device
  raised access or a change was pending) and holds a queued message while you edit it (`#124` needs
  a `900012.4` server; against an older server, the draft returns to the composer if the message
  starts first).
- **Transport performance & faster recovery (`#102`, `#104`, `#107`, `#109`, `#110`, `#112`,
  `#113`)**: streams text deltas instead of full reply bodies while agents write, removes duplicate
  timeline rows from shared and linked opening snapshots, sends provider deltas to web and desktop,
  routes live thread events only to listening threads, throttles busy thread-row updates and mobile
  list rebuilds, opens long threads without scanning their whole history (SQLite migration `138`,
  `138_LiveWindowReadIndexes`, which builds eight indexes on first startup after upgrade), and
  recovers faster after Mac sleep, phone lock, and network changes.
- **Mobile (iOS build `900012.4`; previous shipped iOS build was `900012.1`) (`#114`, `#115`,
  `#118`, `#121`, `#122`, `#124`, `#128`, `#131`)**: rolls up all mobile changes since `900012.1`
  (including `900012.3` mobile updates such as native iOS `URLSession` reconnects `#95`, Connect
  naming `#90`, session sign-out `#91`, multi-account Linear `#94`, provider sign-in `#97`, shared
  standing instructions `#99`, and mobile draft safety fixes `#100`), adds starting threads from
  issues (`#122`), choosing a project's main issue tracker (`#119`), agents, notes, and linked
  threads (`#101`, `#118`), Personal/team switching and keeping **Arrange threads** inside the
  selected team (`#108`, `#115`), sharing an environment with a team with live list updates (`#111`,
  `#131`), access-mode enforcement (`#121`), queued-message editing (`#124`), **Edit task** draft
  restoration (`#128`), and three crash fixes: opening Settings over the project picker (`#114`),
  tapping the row of an open thread on iPhone Duo (`#128`), and folding iPhone Duo with a page open
  above a pull request (`#122`, which also restores Back in split view).
- **Database upgrades**: upgrading a host from `900012.3` applies SQLite migrations `136`
  (`136_OrchestrationRosterAndLaunchNotices`), `137` (`137_TeamHostFullAccess`), and `138`
  (`138_LiveWindowReadIndexes`); no Connect relay database migrations are added.

## 0.1.12-nightly.20261121.kl42-900012.3

kl42 Code release on the same upstream baseline `v0.1.12-nightly.20261121.5064` (series `900012`,
revision `3`; iOS build `900012.3`), compared with `0.1.12-nightly.20261121.kl42-900012.1`
(`e4c238c824`). Revision `900012.2` was a local macOS desktop hotfix for Studio and M5 Air carrying
the profile-reopen fix from `#89`.
[PR #89](https://github.com/kl42dev/kl42code/pull/89) ·
[PR #90](https://github.com/kl42dev/kl42code/pull/90) ·
[PR #91](https://github.com/kl42dev/kl42code/pull/91) ·
[PR #92](https://github.com/kl42dev/kl42code/pull/92) ·
[PR #93](https://github.com/kl42dev/kl42code/pull/93) ·
[PR #94](https://github.com/kl42dev/kl42code/pull/94) ·
[PR #95](https://github.com/kl42dev/kl42code/pull/95) ·
[PR #96](https://github.com/kl42dev/kl42code/pull/96) ·
[PR #97](https://github.com/kl42dev/kl42code/pull/97) ·
[PR #99](https://github.com/kl42dev/kl42code/pull/99) ·
[PR #100](https://github.com/kl42dev/kl42code/pull/100)

- **Desktop profile reliability (`#89`)**: reopens the separate macOS kl42 Code Desktop profile from
  Finder and the Dock, refuses to silently fall back to the service home on profile lookup errors,
  and keeps Local environment off when a selected profile's settings file is unreadable.
- **Connect naming & session sign-out (`#90`, `#91`)**: renames visible "WS Connect" copy to
  "Connect" across web, desktop, and mobile (fixing untranslated relay warnings), identifies desktop
  sessions by hostname, and lets users and administrators sign out individual or all sessions
  (`sessionManagementV1` on the Connect relay).
- **Performance & sidebar organization (`#92`, `#93`)**: imports upstream fixes for streaming thread
  shell refreshes and bounded agent history reads, adds environment filtering to the web/desktop
  sidebar alongside mobile, and lets users rename and focus sidebar groups per device.
- **Multi-account Linear & provider sign-in (`#94`, `#97`)**: adds multi-account Linear connections
  with SQLite migration `135` (`135_IssueTrackerAccounts`) and linked-issue support on No-project
  threads; adds in-app Claude Code and Codex CLI sign-in across web, desktop, and mobile with
  confirmation before interrupting running work or signing out.
- **Connections, SSH & Machine Update Center (`#95`, `#96`)**: imports upstream fixes for SSH
  reconnects, route selection, live-buffer resubscription, and native iOS `URLSession` reconnects
  after network changes; adds a unified machine update view with checksum-verified release checks
  and busy-restart protection (`serverUpdateReadiness`).
- **Shared standing instructions & project revision sync (`#99`)**: adds Library `instructions`
  components, checkout prompt defaults (`t3.json`), cross-provider `ActivePrompts` delivery with
  inheritance, and `library_sync_project` revision syncing across environments.
- **Security & data safety fixes (`#100`)**: imports upstream fixes for sandboxed XML/MCP apps,
  symlink-aware checkout and commit guards, refusing ref switches while a thread works in a shared
  checkout (known note: the refusal message currently stays English across locales), updated preview
  Chrome, `/clear` boundary handling, `native/resource-monitor` hardening, and mobile/web draft
  safety.

## 0.1.12-nightly.20261121.kl42-900012.1

First kl42 Code release on the same upstream baseline `v0.1.12-nightly.20261121.5064` (series
`900012`, revision `1`; iOS build `900012.1`), compared with `0.1.12-nightly.20261121.ws-900011.13`
(`793e7e071f`).
[PR #77](https://github.com/kl42dev/kl42code/pull/77) ·
[PR #78](https://github.com/kl42dev/kl42code/pull/78) ·
[PR #79](https://github.com/kl42dev/kl42code/pull/79) ·
[PR #80](https://github.com/kl42dev/kl42code/pull/80) ·
[PR #81](https://github.com/kl42dev/kl42code/pull/81) ·
[PR #82](https://github.com/kl42dev/kl42code/pull/82) ·
[PR #83](https://github.com/kl42dev/kl42code/pull/83) ·
[PR #84](https://github.com/kl42dev/kl42code/pull/84) ·
[PR #85](https://github.com/kl42dev/kl42code/pull/85) ·
[PR #86](https://github.com/kl42dev/kl42code/pull/86) ·
[PR #87](https://github.com/kl42dev/kl42code/pull/87)

- **kl42 Code brand cutover**: transitions the app identity, artwork, `kl42code://` desktop
  protocol, `kl42code` CLI/service naming, and release/signing guards
  (`KL42CODE_RELEASES_REPOSITORY`, `KL42CODE_APPLE_TEAM_ID`) from T3 Code WS to kl42 Code while
  leaving existing `~/.t3` homes and services untouched until `kl42code migrate-from-t3 --apply`
  runs (including Linux ext4 rollback fingerprinting so concurrent replacements are never
  overwritten). Existing WS `900011.x` hosts cannot self-update across the brand change and
  install `900012.1` directly via the `kl42code` CLI.
- **Personal Environments & One-Tap Connect All**: account owners on self-hosted WS Connect can
  enroll their own environments without a team, probe reachability without sending credentials,
  edit saved addresses, remove enrollments (revoking all issued device sessions), and connect one
  or all personal environments and team servers in one tap on web, desktop, and mobile (restoring
  opened hosts on mobile restart).
- **Mobile fixes & localization**: fixes an iOS native `RNSScrollViewMarker` crash when opening
  **Settings → Connections → WS Connect**, prevents version and brand-credit overflow in mobile
  **About**, exports `@t3tools/shared/brand` for CommonJS Expo config loading, and translates 191
  previously untranslated strings across all 9 non-English locales.
- **Self-hosted relay migration & backup resilience**: accepts out-of-order and subset Drizzle
  migration ledgers during `migrate`, `serve`, and backup `restore` while still refusing unknown,
  duplicate, or altered entries, and upgrades 28-row Vault archives during restore without losing
  `vaultKeyIds`.
- **CI & documentation**: migrates kept workflows from Blacksmith to GitHub-hosted `ubuntu-24.04`
  runners, runs mobile native static analysis on Linux, stabilizes Vitest Chromium memory and
  relay backup test limits, and updates `README.md` with kl42 Code screenshots, fork comparison,
  and trademark policy.
- Upgrading from `900011.13` applies SQLite migration `134` (`134_AuthPersonalHostAccess`) on
  hosts and PostgreSQL migration `20261229120000_personal_host_enrollments` on self-hosted
  relays.

## 0.1.12-nightly.20261121.ws-900011.13

This revision keeps the upstream baseline `v0.1.12-nightly.20261121.5064`.
[T3 PR #75](https://github.com/klukacin/t3code-ws/pull/75)

- **Push and pull requests** keep your chosen source, destination and base through the operation.
  If the checkout or destination changes, restore the intended settings and retry.
- **New branches** use the parent set by Git when there is no recorded PR base. If a recorded
  base is missing locally, fetch it or clear the stale branch settings before trying again.
- **Fork PRs** keep their original head. To send a topic branch to a separate fork, create a PR
  against the repository it tracks. T3 refuses to shorten names such as `origin/main` onto a
  default branch.
- **Publish repository** verifies the actual push destination, including HTTPS retries. If a
  redirect blocks the first push, correct the remote settings and push to the repository already
  created.

## 0.1.12-nightly.20261121.ws-900011.12

Next WS release on the same upstream baseline `v0.1.12-nightly.20261121.5064` (revisions `.3`–`.11`
were consumed by local USB mobile check builds so every build keeps a unique version), compared
with the `0.1.12-nightly.20261121.ws-900011.2` source (`10ead547b5`).
[T3 PR #71](https://github.com/klukacin/t3code-ws/pull/71) ·
[T3 PR #73](https://github.com/klukacin/t3code-ws/pull/73)

- **WSurf Agent Micro Window** adds an optional `wsurf-micro` preview host for agent `preview_*`
  tools, configured per environment in **Settings → Browser → Agent access** on web and
  **Settings → Threads → Preview browser** on mobile with an explicit pairing token and access
  tier ([WSurf preview guide](../user/wsurf-preview.md)).
- **Skills** replace the separate Library, active-prompt and Connect registry managers with one
  Skills view on web, desktop, iOS and Android (**Settings → Skills**, the thread's Skills sheet,
  the command palette and legacy Library links). A link naming a Connect space waits for sign-in
  and the registry, then opens once.
- **Skill placements** add reviewed **Copy** install, update, removal, **Undo** and repair, and
  **Link** placements that follow a project across its worktrees (per-checkout **Relink** and
  automatic links in new worktrees), with previews, history and a placement operations sheet on
  web, desktop and mobile. Storage cleanup never removes a skill that is in use.
- **Stop controls**: a guarded composer **Stop** for exact remote work and **Stop** / **Stop all**
  in the Agent panel's **Tasks** section on web, desktop and mobile. Off by default; with the
  capability off, previous controls run unchanged.
- **Vault and backups**: a sealed local secret store with a verified host key (convert a home and
  convert it back), `t3 backup create|verify|restore|recover` archives made while the server runs
  and verified without the host key, sealed restore that recovers from an interrupted run, and a
  launcher that holds the database while a service update is pending (`t3 service abandon-update`).
  The relay's Vault API, offline recovery and key tooling ship dormant until an operator
  provisions a key; ordinary Connect traffic is unaffected
  ([backup and restore runbook](backup-restore.md)).
- **GitHub pull requests** can choose their base and push destination with repository-local
  `t3.prRemote` / `t3.pushRemote` (shared by all worktrees) or per call with `baseRemote` /
  `pushRemote` over RPC and MCP. Explicit base branches are verified on the target remote before
  pushing and qualify open-PR reuse, and overlapping or slash remote names keep the original pull
  upstream ([source control guide](../user/source-control.md)). Agents ask before writing Git
  metadata, and a server whose Git is older than 2.31 shows one advisory.
- **Mobile Team Hosts**: the Code list shows WS Connect team servers (newest five active threads
  per project, full list on demand) and reconnects the chosen host after restart; **Disconnect**
  removes it. Conversations are readable and the reply composer keeps a failed draft. Trusted
  Operators can **approve once**, **decline** or **Stop** one foreground run from the phone;
  mobile **Stop** is gated on host foreground-Stop support (hidden and blocked on `900011.2`
  hosts so background work cannot be killed while approvals and replies continue working) and is
  refused when it would end background work. Viewers stay read-only. There is no new-thread or
  session-wide approval control.
- **WS Connect sign-in forms** on iOS and Android scroll the focused field above the keyboard, and
  Skills review controls on Android meet minimum touch sizes.
- **Physical iPhone over USB**: on a local Mac, agents and the Device panel can use one wired,
  paired iPhone (explicit host and device, an open session, on-demand screenshots, current agent
  consent). There are no simulator controls on the phone; Linux, SSH, Expo and Simlock hosts are
  not supported.
- **Default relay**: `900011.12` builds configure WS Connect's default relay address at build time
  (`T3CODE_WS_CONNECT_URL`) for a private mesh deployment. Clients without a manual relay override
  sign in once more after upgrading; a relay set in **Settings → Connections → WS Connect** is
  preserved.
- **Pi Durable, context policy, queue and upstream fixes**: includes Pi Durable D3–D5, context
  policy G3b/G3h and context rescue, plus 41 retained upstream cherry-picks beyond
  `v0.1.12-nightly.20261121.5064` (recorded in `docs/operations/ws-release.json`) and 1 JS-only
  iOS keyboard-dismiss port covering tunnel restarts, queue/steer, Git, images, diffs and provider
  adapters.
- Upgrading from `900011.2` applies seven SQLite migrations (`127`, `128`, `129`, `130`, `131`,
  `132`, `133`) and, for self-hosted relays, one PostgreSQL migration
  (`20261202090000_ws_connect_vault`). Back up before upgrading; to return to `900011.2`, stop the
  server and restore that backup first.

## 0.1.12-nightly.20261121.ws-900011.2

Second WS release on the same upstream baseline `v0.1.12-nightly.20261121.5064`, compared with
the `0.1.12-nightly.20261121.ws-900011.1` source (`60dc5d7e97`).
[T3 PR #70](https://github.com/klukacin/t3code-ws/pull/70)

- **Agent panel** on web, desktop and mobile shows **Session** details, **Context** usage with
  **Compact now**, and **Stats** for thread and last-turn totals (**At least** when turns have
  unknown cost). Its read-only **Tools** section (collapsed, no switch) shows which T3 tool groups
  the agent gets and why, plus observed provider tools on direct full-access threads. Its read-only
  **Tasks** section lists running and waiting work (current turn, approvals, queued and held
  messages, scheduled runs, delegated tasks, pull request watches) with no Stop, Stop all or
  recent-stops history—use existing thread controls (exact server-side stops are off by default).
- **Context policy** (Agent panel and **Settings → Projects** / mobile **Settings → Threads**) is
  stored choice, status and display only: no provider applies custom thresholds in this build,
  **Off** does not stop Claude's idle compaction, T3 boundary compaction and rescue are not
  included, Team Host has no policy surface, and linked previews show status unknown.
- **Chat mode** adds a **Code / Chat** sidebar switch on web, desktop and mobile (plus command
  palette and optional keybinding) for date-grouped project-less threads across eligible
  environments, with **Primary chat environment** and **Offer Chat** in **Settings → Chat**.
- **Follow-up behavior** adds **Interrupt and send** alongside **Queue** and **Steer** on web,
  desktop and mobile. On web and desktop, **Stop** stays beside Send with a per-thread delivery
  menu (plus command palette and optional shortcut); mobile long-press chooses per message. Pending
  approvals own the send control until cleared.
- **Active prompts** (Labs, off by default) lists skills across all enabled providers, delivers
  readable copies (**Delivered by T3**, preferring personal copies) to providers without them,
  handles duplicate names, refuses stale edits or deletes, and adds a read-only **T3** section for
  built-in session instructions. On mobile, filtered skills stay reachable above the keyboard.
- **WS Connect** auto-loads the Connect registry after sign-in, remembers desktop sign-in in OS
  secure storage (session-only when unavailable), and lets you change or clear the relay address in
  **Settings → Connections → WS Connect** on web, desktop and mobile (switching signs you out and
  disconnects Team servers).
- **WS Connect teams and accounts** add multiple teams, per-team Libraries with publisher names,
  multi-team Team Host sharing (host-owner approval and signed cross-device handoffs), 48-hour
  invitations, password resets, action records, closed Private Library inspection and transfer,
  account display names, sign-out-everywhere session views, and a searchable member picker that
  never silently changes an existing member's role.
- **Provider endpoints and gateway presets** in **Settings → Providers** add custom API
  **Endpoint** URLs, server-stored keys or bearer tokens, and **Ignore the machine's provider
  variables** for Claude and Codex; **Config folder** isolation for OMP and Pi; and Kimi/GLM
  coding-plan **Gateway presets** (none configured by default) for Codex and Claude Code text and
  tools, recording observed preset tokens without per-turn pricing (images and app-generated text
  are unavailable; gateway image translation and the managed OMP gateway process are off by
  default).
- **Pi Durable** (durable starts, protected steers and recovery presentation) is off by default
  behind its product gate, with nothing visible while closed.
- Encrypted **backup and restore** ships with a [backup and restore runbook](backup-restore.md):
  `t3 backup create|verify|restore` (`--replace` rollback, `--new-identity` clones clearing Team
  Host approvals, `--no-attachments`), `age`-encrypted relay backup scripts verifying PostgreSQL
  versions and legacy teams, and a relay administrator password recovery command.
- **Session, approval and access fixes:** Force stop with a waiting follow-up no longer starts a
  new provider session; background commands, subagents and monitors wake their starting provider
  instance and are no longer dropped while it is edited in Settings; provider switches keep another
  active session's T3 tool access; replacing a Claude session no longer replays old background
  tasks. Pi and OMP approvals no longer carry across replacement, mismatch or stricter modes; ACP
  isolates permission modes and wake routing per native session, and refused user turns no longer
  cancel parked approvals. Outside MCP clients and linked environments gain issue tracker access
  (**Read only** to read; **Supervised**–**Full access** to write and link), tool search omits
  hidden or ungranted browser/device tools, ACP sends browser instructions only with **Agent
  browser access** on, and `fx` skill discovery no longer walks past home or into symlinked files.
- **Image and media fixes:** Refused image attachments explain why before sending (rejecting
  Antigravity GIFs; requiring a T3-started OpenCode 2 server). Inline image data is stripped from
  new tool activity and provider errors in thread history (keeping chat attachments and previews),
  and new diagnostic logs omit recognized image data.
- Upgrading from `900011.1` applies eight SQLite migrations (`113`, `114`, `115`, `116`, `118`,
  `119`, `123`, `125`) and, for self-hosted relays, eight PostgreSQL migrations. Back up before
  upgrading; to return to `900011.1`, stop the server and restore that backup first.

## 0.1.12-nightly.20261121.ws-900011.1

First WS release candidate on `v0.1.12-nightly.20261121.5064`
(`1a9a858d457340dfb7007b66171eec50a6f3f75e`), compared with the production
`0.1.11-nightly.20261117.ws-900009.3` source. [T3 PR #65](https://github.com/klukacin/t3code-ws/pull/65)

- Projects can span several repositories. A task folder gives selected repositories their own
  worktrees, diffs and Git actions. Existing projects keep their checkout and thread history.
  [T3 PR #62](https://github.com/klukacin/t3code-ws/pull/62)
- On web, desktop and mobile, filter Issues by project checkout, including separate checkouts of
  the same repository. Saved views remember the checkout. Forgejo repositories with Issues
  disabled show an empty list. [T3 PR #58](https://github.com/klukacin/t3code-ws/pull/58)
- Project Issues can cover several Linear teams. The existing team remains the default for new
  issues, and agents can specify another team in the project's binding.
- Linked environments can serve read-only threads. Eligible users can connect from a linked thread
  or link through an intermediary. WS device sharing still requires its own explicit grant.
- Desktop folder selection can use the paired local service when the bundled server is off.
  The composer ranks path prefixes first. The stable upgrade also includes a timeout for Git
  cleanup fetches, live Codex speed changes and HEIC image support in the desktop client.
- oMLX is a provider for local Apple Silicon models, on the same or another machine. It runs
  coding sessions through Claude Code with your Claude settings and plugins. The oMLX URL and
  API key still decide routing, and the chat picker lists only the chat models oMLX advertises.
  [T3 PR #67](https://github.com/klukacin/t3code-ws/pull/67)
- **WS Connect** and **Library** are separate pages under Settings → Connections on web, desktop
  and mobile instead of sections of Environments. Library lists Private and Team Library packages
  and opens a project's Library selection. Old links to those sections still open them.
- Thread details and the thread menu on web and desktop, and the thread's top bar on mobile (the
  More actions menu on Android), open the thread's project settings on its own environment and
  checkout, also when the project has another checkout on the same machine.
- Claude Code loads the checkout's pinned Library plugins alongside configured `--plugin-dir`
  entries. The Library copy takes precedence when the same path appears twice.
  [T3 PR #61](https://github.com/klukacin/t3code-ws/pull/61)
- This candidate pins private OMP 19.1.0 (`5430519b0512809d6486a9584e0d5923d325d7ab`).
  OMP 18.22.2 (`780a28a449933d24a84cedd7b4271e9f3e177b5e`) is the source selected for the
  next 18.x runtime. Older T3 servers use the private 18.x update channel. Servers that support
  native forms can use the separate 19.x channel.
  [T3 PR #59](https://github.com/klukacin/t3code-ws/pull/59) ·
  [T3 PR #60](https://github.com/klukacin/t3code-ws/pull/60) ·
  [OMP PR #1](https://github.com/klukacin/oh-my-pi-ws/pull/1) ·
  [OMP PR #2](https://github.com/klukacin/oh-my-pi-ws/pull/2)
- Submit or dismiss native OMP forms on web, desktop and mobile. Invalid answers leave the form
  open, and T3 checks session ownership before settling dialogs. T3 cancels forms that request
  sensitive input or a file. OMP 18 selection and ordinary text prompts still work. Requests
  for secret text input are cancelled.
  [T3 PR #64](https://github.com/klukacin/t3code-ws/pull/64)
- Managed OMP instances block a major switch while sessions or a daemon still own the runtime.
  Close those sessions and wait for the daemon to exit. Before rolling back the T3 server, use
  `rollback --legacy` to restore the host's previously installed, verified 18.x runtime, which
  can be 18.22.0.
  [T3 PR #63](https://github.com/klukacin/t3code-ws/pull/63)
- **Active prompts** (Labs) now opens a full manager on web, desktop and mobile with explicit
  On/Off switches, separated Active vs Available lists, inline `SKILL.md` preview, editing,
  creation and deletion, plus project and environment default active prompts that threads inherit
  until customized or reset.
- Upgrading from 900009.3 preserves WS migration 99 and applies seven SQLite migrations
  (106–112) for recovery and read indexes, thread item counts, issue scopes, tracked project
  folders and task folders. Take a consistent snapshot of
  `userdata/statev2.sqlite` before upgrading. To return to `900009.3`, stop the upgraded server
  and restore that snapshot before starting the older server.

## 0.1.11-nightly.20261120.ws-900010.1 (source milestone)

- Merged stable `v0.1.11` (`59651c1761f6c63e9b6056839067066968e6a406`), published November
  20, 2026. The version format keeps `nightly` in the display version for the stable baseline.
- Upstream `47888ec226` includes the cleanup fetch timeout and garbage-collection fixes,
  `8009cd8c3b` includes live Codex speed changes, and `d085ee5d15` includes HEIC decoding under
  the desktop content security policy. All three are part of this baseline.
- Upstream `6927cfe2ad` supplies local workspace selection when the bundled desktop server is
  off. Folder activation and the command palette use the same selection, which finds the paired
  service sharing the desktop app's T3 home.
- Desktop absolute and `~/` paths in the composer use the folder browser's search ranking.
  Prefix matches come first, followed by partial and fuzzy matches. Dotfiles appear when the
  name you type starts with a dot.
- Claude Code loads the checkout’s pinned Library plugins alongside configured `--plugin-dir`
  entries. The Library copy takes precedence when the same path appears twice.
- SQLite keeps `099_AuthTeamHostAccess` as shipped and records upstream migrations 099–102 as
  WS 106–109. Any following upstream migrations use the same +7 offset, so upstream 103–105
  advance WS databases at 109 to 110–112.

## 0.1.11-nightly.20261117.ws-900009.3

- Shipped server, desktop and mobile source `6ac922cfd4033c4b53f87e9c3fbb5b31d311d671`,
  tree `b448312b4e8797ff3497b351b36be881a119793d`. It uses upstream
  `v0.1.11-nightly.20261117.4838` (`ea6d3fc30fb066635f31326f49b85cdee8fbf8d7`) and the
  three upstream fixes listed under 900009.1.
- The T3 source records OMP gitlink `da78c119a61f5d49cb24032475aa2eeb16bb4d45`. The separately
  built WS OMP runtime `18.22.0-ws.900009.2` used `5d3e8741f444bdf36e385e6750516d02fde26b0f`,
  which includes two subsequent settings commits.
- Self-hosted WS Connect adds local accounts, private and team Library spaces, and direct access
  to enrolled team servers. Host administrators choose the maximum profile, and members use
  short leases bound to their device key. Unlinking a host ends its team sessions.

## 0.1.11-nightly.20261117.ws-900009.2

- **Groups** in Settings → Labs adds collapsible sidebar groups for whole projects and
  individual threads across environments. A collapsed group shows work in progress and
  requests for your attention. Deleting a group returns its projects and threads to Ungrouped.
- **Library** stores exact package and component revisions in each environment. Review a local
  directory or public GitHub subtree before importing. Select revisions for new Codex, Claude
  Code and OMP sessions, or commit `t3.json` and its generated Library lock to pin a checkout
  and its worktrees. Transfer reviewed revisions over existing environment links.
- **Agent capabilities** shows named MCP connectors and plugins when configuration or existing
  runtime observations are available. The panel identifies the source, scope and time of each
  observation and distinguishes declarations from loaded capabilities.
- **Connect registry** keeps reviewed Library revisions and registered projects with placements
  in an optional account-scoped relay. Publish and pull explicit revisions, including when the
  source environment is offline. Availability depends on the client's Connect configuration and
  the relay's registry setting.
- The upstream baseline and its selected commits are recorded in [WS release policy](ws-release.json).

## 0.1.11-nightly.20261117.ws-900009.1

From [PR #54](https://github.com/klukacin/t3code-ws/pull/54) and
[PR #55](https://github.com/klukacin/t3code-ws/pull/55). The new upstream baseline and
OMP runtime advance the WS series to `900009`, starting at revision 1.

- **Active prompts** (Labs, off by default): pin provider skills as standing instructions
  for a thread. Enable it in Settings → Labs, then pin from **Active prompts** in the
  thread details panel on web and desktop, or the header pin menu on mobile. Changes
  take effect on the next user-started turn, not a steer of a running turn. Autonomous
  continuations can keep earlier instructions; OMP and Pi may continue without them.
  Forks keep pins. Turning Labs off preserves pins and sends a revocation block on the
  next applicable start. Agents read and set pins with `t3_thread_configure`.
  On web and desktop, the setting appears only when every connected server in the
  current settings scope supports it; mobile offers it per supported connected server. See
  [Active prompts](../user/composer.md#active-prompts).
- Upstream baseline: nightly `v0.1.11-nightly.20261117.4838` (`ea6d3fc30f`, 732 commits
  after `1f45f14ae8`), plus three upstream fixes picked with `-x`: storage cleanup's
  merge-check fetch no longer times out at 30 s or starts `git gc` (`47888ec226`,
  [upstream #38174](https://github.com/pingdotgg/t3code/pull/38174)), a Codex speed pick
  made during a running turn reaches Codex (`8009cd8c3b`,
  [upstream #38169](https://github.com/pingdotgg/t3code/pull/38169)), and HEIC previews
  decode under the desktop CSP (`d085ee5d15`,
  [upstream #38188](https://github.com/pingdotgg/t3code/pull/38188)). It brings, among
  others, issue trackers with an Issues tab on mobile, sparse-checkout patterns for new
  worktrees in `t3.json`, a wider Duo portrait sidebar, and Cursor resuming stopped turns
  natively.
- Kept WS features: private update routing, device-sharing consent alongside upstream
  peer-link purposes, worktree ownership markers and submodules, detached-worktree branch
  confirmation, per-message Plan/Build mode on mobile, and OMP in the usage view. Worktree
  submodules now read `.gitmodules` from `HEAD`, so sparse worktrees get them, and one
  failing submodule no longer stops the others. Upstream's mobile Mark unread is in the WS
  thread menu, including the thread header.
- Rescanning unchanged OMP sessions no longer reports them as newly imported.

### OMP runtime 18.22.0

- The OMP runtime is upstream `v18.22.0` (`3e8cff3b7c`), pinned to `da78c119a6` on
  `t3/rpc-support-18.22.0` of the OMP fork, with the WS RPC patches replayed onto it. WS
  runtime archives will use `18.22.0-ws.900009.1`; binaries and `ws-omp-channel.json` are
  published in a separate release step. The Linux cross-build overlay is re-pinned and
  its patch applies unchanged.
- Deferred plan model switches are now also flushed when a run pauses. Automatic
  continuations can still overtake a switch that is waiting for model metadata.
- Upstream behaviour change: an OMP run stays open while live child agents or queued
  peer messages can wake it, and an abort (Stop) also ends a run paused on background
  work.

## 0.1.10-nightly.20261114.ws-900008.7

From [PR #52](https://github.com/klukacin/t3code-ws/pull/52). Web and mobile; the upstream
baseline and OMP runtime `18.20.2-ws.900008.1` are unchanged.

- Mobile: a `localhost` or `127.0.0.1` link in a thread opens in the environment's
  Browser as a new server tab, so it shows the page on the machine running the agent.
  Other links still open in Safari.
- Web and desktop connected to another machine: such a link opens in the in-app Browser
  on that environment, even with links set to open in the system browser. Modifier and
  middle clicks still open the system browser. Local connections are unchanged.

## 0.1.10-nightly.20261114.ws-900008.6

From [PR #50](https://github.com/klukacin/t3code-ws/pull/50). Mobile only; the upstream
baseline and OMP runtime `18.20.2-ws.900008.1` are unchanged.

- Mobile: brings four upstream iPhone Duo fixes (#37081, #37091, #37265, #37571). The
  scroll-edge bleed view no longer keeps KVO observations on scroll indicator insets,
  which crashed the app on a Duo when it was moved into split view.

## 0.1.10-nightly.20261114.ws-900008.5

From [PR #46](https://github.com/klukacin/t3code-ws/pull/46),
[PR #47](https://github.com/klukacin/t3code-ws/pull/47) and
[PR #48](https://github.com/klukacin/t3code-ws/pull/48). Mobile-focused; the upstream
baseline and OMP runtime `18.20.2-ws.900008.1` are unchanged.

- Mobile: the keyboard no longer covers the pairing code field on small iPhones.
- Mobile: on an iPhone Duo, folding or unfolding no longer remounts the open
  Settings page, so a "Pull linked environments" result (and its Import) survives.
  Every pull now shows a summary ("N new, M already on this device, K unavailable")
  on mobile and web, and the server records transfer counts on its span.
- Mobile: long press the thread title in the header for the thread's menu; in split
  view, double tap it to scroll the thread list to the open thread.

## 0.1.10-nightly.20261114.ws-900008.4

From [PR #41](https://github.com/klukacin/t3code-ws/pull/41),
[PR #42](https://github.com/klukacin/t3code-ws/pull/42) and
[PR #43](https://github.com/klukacin/t3code-ws/pull/43). The upstream baseline and
OMP runtime `18.20.2-ws.900008.1` are unchanged. This is the first WS release
published to `klukacin/t3code-ws-releases` for in-app server updates.

- **Update server**, `t3 update` and `t3 service install` on a WS build download
  WS server releases only from the private `klukacin/t3code-ws-releases`
  repository through the host's authenticated GitHub CLI, like the WS SSH
  launcher, and still verify archives against the release's `SHA256SUMS`.
  Previously they requested the public upstream release and failed with an
  HTTP 404. A missing or unauthenticated GitHub CLI, or an unpublished release,
  now fails with setup instructions; there is no public fallback. `t3 update` without
  a version picks the newest WS release there, and mobile's public release check
  no longer offers upstream releases to WS servers. WS logic lives in
  `cloud/wsReleaseSource.ts`, called from `pinnedRuntime.ts` and `cli/update.ts`.
- WS desktop builds hide **Update track** (Stable/Nightly), and a WS server
  refuses npm release lookups: WS has its own release line, not upstream tracks.
- With the bundled local environment off, the desktop app treats a server whose
  environment ID matches its own T3 home's `environment-id` (the same machine's
  service, reached at any address) as this computer: folders drop or paste into
  the composer, and `@/…` or `@~/…` suggests files and folders on this computer
  through `filesystem.browse`, which gains optional `includeFiles` (request) and
  `truncated` (result) fields. Picking a folder opens it in the query; "Use this
  folder" or a file inserts the link. Spaces are typed and written back
  shell-escaped (`Application\ Support`); dot entries show once the name starts
  with `.`. A same-ID relay or SSH connection counts as this computer too.
  WS-owned in `chat/wsLocalPaths.ts` and `chat/useWsComposerLocalPaths.ts`.
- The same rule picks where local folders open as projects: with the bundled
  environment off, folders dropped on the sidebar open on this computer's paired
  service, never a remote machine, and the command palette's path browsing defaults
  to it and offers the native folder picker. Add project still asks which environment
  to use when several are connected. The renderer's `t3 app` activation
  handler shares the target, but the desktop app still starts no control socket
  with the bundled environment off. WS-owned in `state/wsLocalWorkspace.ts`.

## 0.1.10-nightly.20261114.ws-900008.3

- WS app icons (default, metal and glass) with an icon picker in Settings →
  Appearance on mobile and desktop
  ([PR #39](https://github.com/klukacin/t3code-ws/pull/39)).
- OMP runtime `18.20.2-ws.900008.1`
  ([PR #36](https://github.com/klukacin/t3code-ws/pull/36)), details below.
- The upstream T3 baseline is unchanged. Mobile builds already used
  `900008.2` from `aa7d86efad`, so this source takes revision 3.

### OMP runtime 18.20.2-ws.900008.1

- The OMP runtime is upstream `v18.20.2` (`7c49c11aa5`, 1756 commits after
  `v18.18.6`), pinned to `908e7bf5b4` on `t3/rpc-18.20.2` of the OMP fork. WS
  runtime archives will use `18.20.2-ws.900008.1` and keep upstream self-update
  disabled. Binaries and the `ws-omp-channel.json` channel are published in a
  separate release step. The self-update build overlay still applies, and the
  Linux cross-build overlay is reviewed for the new pin.
- Kept OMP RPC patches; upstream has no equivalent yet: native plan review over
  RPC and scoped child dialogs, settings and model roles for RPC hosts
  (including flushed writes and map-setting validation), and plan retention
  and restore across session reload and nested session transitions.
- A native plan review answered after `/fresh` is accepted again, and child
  dialogs opened after `/fresh` are no longer auto-cancelled (`908e7bf5b4`).
- Reduced: plan approval in the shared plan controller takes upstream's
  `PI_NO_TITLE` guard on the seeded session name, so the TUI and RPC paths stay
  identical. No OMP RPC patch is retired by this upgrade.
- An `ask` checkbox question answered field by field shows ☑/☐ on each option,
  from the checked state OMP now sends with each `select`. Prompts include the
  form's surrounding text (upstream
  [#18927](https://github.com/can1357/oh-my-pi/issues/18927),
  [#18929](https://github.com/can1357/oh-my-pi/pull/18929)).
- Upstream `v18.20.2` removes `task.file`/`taskFile` and the `blocked` todo
  status, and changes the secret placeholder format. T3 reads none of the
  removed fields; it still accepts `blocked` todos from older runtimes.

## 0.1.10-nightly.20261114.ws-900008.2

- **Add environments from <environment>** (renamed from "Add environments
  linked to …") shows its progress on the tapped row and its result right
  under it, on mobile and web
  ([PR #37](https://github.com/klukacin/t3code-ws/pull/37)).
- The upstream baseline and OMP runtime `18.18.6-ws.900005.1` are unchanged.

## 0.1.10-nightly.20261114.ws-900008.1

- Manually selected upstream baseline `1f45f14ae865f6e199a36328bb088d36960cf77c`
  (19 commits after nightly `v0.1.10-nightly.20261114.4695`, 1470 commits after
  `20c3dd3689`). The new upstream baseline advances the WS series to `900008`,
  starting at revision 1. The three upstream fixes previously carried on top of
  the baseline are now part of it.
- Retired WS patches, now provided upstream:
  - SSH launch waits for a background service's server instead of starting a
    second one, and fails without a second server when the owner never answers
    (`0c306f4520`, [upstream #36672](https://github.com/pingdotgg/t3code/pull/36672));
    a stale remote pid file is ignored (`d5dc111599`,
    [upstream #26963](https://github.com/pingdotgg/t3code/pull/26963)).
  - **Import existing sessions** finds linked-worktree sessions (`2d5e0ae2bd`,
    [upstream #36242](https://github.com/pingdotgg/t3code/pull/36242);
    `13f89ae0a7`, [upstream #36608](https://github.com/pingdotgg/t3code/pull/36608)).
  - Storage cleanup keeps worktrees that contain nested repositories
    (`8753c74899`, [upstream #25241](https://github.com/pingdotgg/t3code/pull/25241)).
    Worktree removal keeps the WS nested-worktree guard.
  - Development database seeding keeps pull-request links as arrays
    (`0951791089`, [upstream #33908](https://github.com/pingdotgg/t3code/pull/33908)).
- Session import keeps WS's main-checkout resolution as a hook on top of
  upstream's linked-worktree import (`2d5e0ae2bd`,
  `project/wsSessionMainCheckout.ts`): worktrees of a separate git dir or a
  submodule count toward their main checkout, a separate git dir named `.git`
  goes to the checkout that uses it rather than its parent folder, and
  unmarked worktrees in the configured or previous worktree folders are not
  imported.
- Reduced: the OMP updater uses upstream's Bun path detection first and WS
  discovery only for custom Bun locations.
- Kept WS features now live mostly in WS-owned modules called from small hooks
  in upstream files: worktree ownership (`worktreeOwnership.ts`, also guarding
  upstream's shared `restoreMissingWorktree`), t3.json `worktreesDirectory`,
  worktree submodules (`vcs/worktreeSubmodules.ts`), SSH service start,
  recycled-PID check and non-loopback forwarding (`packages/ssh/src/wsLaunch.ts`,
  `cli/wsSshHelper.ts`), the macOS stable launcher (`cloud/wsServiceLauncher.ts`),
  overlay-network peer hosts (`peer/wsOverlayHosts.ts`), and Build/Plan per
  message (`orchestration-v2/InteractionModeTurns.ts`, mobile
  `RuntimeModeChange.tsx`). A waiting permission-mode change now applies after
  background work settles without also starting the next queued run directly;
  the mode change starts it when it completes.

## 0.1.9-nightly.20261110.ws-900007.1

- Configured submodules initialize even when the repository has orphaned gitlinks
  ([PR #31](https://github.com/klukacin/t3code-ws/pull/31)).
- Linked environments can be shared between machines
  ([PR #33](https://github.com/klukacin/t3code-ws/pull/33)).
- The upstream baseline and OMP runtime `18.18.6-ws.900005.1` are unchanged.
  The maintainer selected `900007.1` for this WS-only release, overriding the
  usual same-series revision increment.

## 0.1.9-nightly.20261110.ws-900006.1

- Runtime pruning retains the previous version for rollback
  ([PR #26](https://github.com/klukacin/t3code-ws/pull/26)).
- Build/Plan can be selected per message, with interaction mode carried through
  the contracts and orchestrator
  ([PR #27](https://github.com/klukacin/t3code-ws/pull/27)).
- Existing detached-HEAD worktrees are selectable
  ([PR #28](https://github.com/klukacin/t3code-ws/pull/28)).
- Projects can use `defaultThreadEnvMode: "worktree"` in `t3.json`
  ([PR #29](https://github.com/klukacin/t3code-ws/pull/29)).
- SSH launch reuses or starts the installed background service
  ([PR #30](https://github.com/klukacin/t3code-ws/pull/30)).
- The upstream baseline and OMP runtime `18.18.6-ws.900005.1` are unchanged.
  The maintainer selected `900006.1` for this WS-only release, overriding the
  usual same-series revision increment.

## 0.1.9-nightly.20261110.ws-900005.1

- Manually selected upstream baseline `20c3dd3689782bfcb1a04332086d08017028c718`
  (nightly `v0.1.9-nightly.20261110.4478`, 84 commits after `ff7aa5ace3`), plus
  three later upstream fixes, so the baseline is not the unmodified nightly:
  `e5b0718a8a` ([upstream #32374](https://github.com/pingdotgg/t3code/pull/32374),
  checkpoints no longer drop new files when `.gitignore` has blank lines),
  `3cdc504cc9` ([upstream #32359](https://github.com/pingdotgg/t3code/pull/32359),
  linked projects keep their repository identity while it refreshes) and
  `81c3da3856` ([upstream #32471](https://github.com/pingdotgg/t3code/pull/32471),
  a removed worktree keeps its project's skills). In WS a removed worktree
  borrows its project's skills only if T3 created it, the same check that lets
  the next turn recreate it. The new upstream baseline advances the WS series to
  `900005`, starting at revision 1
  ([PR #24](https://github.com/klukacin/t3code-ws/pull/24)).
- The mobile app edits OMP model roles and OMP settings, for the machine or a
  project, from **Settings → Providers → OMP → Models and settings**
  ([PR #22](https://github.com/klukacin/t3code-ws/pull/22)).
- WS mobile builds (`APP_VARIANT=wsagency`) require the full WS version in
  `T3CODE_WS_VERSION` and use its series and revision for the iOS build number
  (`900005.1`) and Android `versionCode` (`900005001`); **About** shows the WS
  version. The app version defaults to the WS line's `3.0.0` unless
  `T3CODE_MOBILE_VERSION` overrides it. A local development or simulator build
  of the variant sets `T3CODE_WS_LOCAL_BUILD=1` instead: it gets no store
  numbers and is named **T3 Code WS Local**, with **About** showing "WS local
  build".

- The stable macOS launcher forwards CLI arguments again, including `--version`
  ([PR #21](https://github.com/klukacin/t3code-ws/pull/21)). Existing Mac
  installations need one `service install` from the new versioned binary to
  replace the launcher; changing the runtime alone does not replace it.
- The OMP runtime is 18.18.6, with the fork's RPC plan-review fixes for native
  review, child approvals and resume
  ([PR #23](https://github.com/klukacin/t3code-ws/pull/23),
  [OMP PR #1](https://github.com/klukacin/oh-my-pi/pull/1)). WS runtime archives
  use `18.18.6-ws.900005.1` and keep upstream self-update disabled.
- SQLite JSON handling in migration 026 and development database seeding keeps
  arrays as arrays when a subquery feeds `json_set`, including model options
  and pull-request links.

## 0.1.8-nightly.20261109.ws-900004.2

- **Import existing sessions** now finds sessions recorded in linked git
  worktrees and attaches imported threads to their worktree. Projects can set
  `worktreesDirectory` in `t3.json`; cleanup and recovery only manage worktrees
  created by T3 ([PR #18](https://github.com/klukacin/t3code-ws/pull/18)).
- Environment links accept NetBird and other `100.64.0.0/10` overlay addresses.
  Custom trusted overlay domain suffixes can be configured with
  `trustedOverlayDomainSuffixes` in `settings.json`. Agents receive link-tool
  guidance only when the Labs setting is enabled
  ([PR #19](https://github.com/klukacin/t3code-ws/pull/19)).

## 0.1.8-nightly.20261109.ws-900004.1

- OMP starts more reliably and waits for RPC readiness before accepting work
  ([PR #11](https://github.com/klukacin/t3code-ws/pull/11)).
- The redesigned **Transfer environments** panel on web and mobile explains
  which routes can be transferred
  ([PR #13](https://github.com/klukacin/t3code-ws/pull/13)).
- OMP model roles and provider settings are available in **Settings**, with
  model tracking and usage reporting. The bundled OMP runtime is 18.18.5
  ([PR #14](https://github.com/klukacin/t3code-ws/pull/14)).
- Linux server archives built on macOS include their own `libatomic`, so the
  target machine does not need to supply it
  ([PR #15](https://github.com/klukacin/t3code-ws/pull/15)).

- Manually selected upstream baseline `ff7aa5ace311c70587631dcedb43f1d92068c342`
  (55 commits after `4c8eb1dfd5`). The first-run Welcome wizard is now upstream's
  single Welcome page; it lists OMP history, and repeat import stays in
  **Settings → Threads → Import existing sessions**. The new upstream baseline
  advances the WS series to `900004`, starting at revision 1
  ([PR #12](https://github.com/klukacin/t3code-ws/pull/12)).
- Developer ID signing keeps the desktop app's microphone and camera
  entitlements; the macOS server is signed with the stable identifier `t3`.
- The macOS background service starts from `<T3 home>/runtime/launcher/t3`,
  so Local Network and folder permissions survive server updates.
- WS builds are named `t3code-ws` (app bundle, About, menus, window titles).
  The bundle ID, T3 home, keychain item, service, CLI and URL schemes are
  unchanged, so existing settings and permissions carry over.

## Unreleased — candidate 0.1.8-nightly.20261109.ws-900003.1

- Manually selected upstream baseline `4c8eb1dfd503fa94986c51b84532604c2abe54bb`
  ([PR #4](https://github.com/klukacin/t3code-ws/pull/4)).
- Native OMP Plan review and child approval integration, pinned to
  `890661d9c220d1c7aafbbbd722d9a222f08a39a8`
  ([PR #5](https://github.com/klukacin/t3code-ws/pull/5)).
- Reviewed project setup proposals in existing Actions
  ([PR #6](https://github.com/klukacin/t3code-ws/pull/6)).
- Private WS OMP install/update through the existing provider, preserving local
  configuration and sessions; upstream self-update disabled in WS artifacts.
- Private SSH runtime bootstrap and verified downloads
  ([PR #3](https://github.com/klukacin/t3code-ws/pull/3)).

This section records source changes, not deployment proof. Studio builds,
platform smoke tests, signing, connected clients and installed provider paths
must be verified in the release manifest. Mobile native Setup, bulk import and
NetBird acceptance are still separate; a source merge is not an IPA upload.

## 0.1.8-nightly.20261109.ws-900002.1

First private WS naming-policy release: signed Mac desktop and Mac/Linux server
archives, with authenticated manual distribution. The built-in desktop updater
was not enabled. Published artifacts remain immutable.
