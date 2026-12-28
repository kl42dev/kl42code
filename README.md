<p align="center">
  <a href="https://github.com/kl42dev/kl42code">
    <img src="./assets/kl42/light/code-icon.svg" width="80" height="80" alt="kl42 Code icon" />
  </a>
</p>

<h1 align="center">kl42 Code</h1>

<p align="center"><sub>by Noscode</sub></p>

<p align="center">An open-source control plane for coding agents — forked from T3 Code.</p>

<p align="center">
  <a href="#screenshots"><strong>Screenshots</strong></a> ·
  <a href="#about-this-fork">About the Fork</a> ·
  <a href="#build-from-source">Build from Source</a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="https://github.com/pingdotgg/t3code">Upstream T3 Code</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/readme/kl42-hero-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./.github/readme/kl42-hero-light.webp" />
    <img src="./.github/readme/kl42-hero-light.webp" width="100%" alt="kl42 Code workspace showing multi-project threads, agent turn results, and built-in Git controls" />
  </picture>
</p>

> [!NOTE]
> **kl42 Code** is an open-source fork of **[T3 Code (`pingdotgg/t3code`)](https://github.com/pingdotgg/t3code)** by T3 Tools Inc., licensed under the [MIT License](./LICENSE). It is maintained independently with selective, manual upstream integrations and additional workflows for multi-host and self-hosted development.

kl42 Code runs the coding agents on your machine and gives them one fast interface across desktop, web, and mobile. It works with Claude Code, Codex, Cursor, OpenCode, Grok Build, Antigravity, Kiro, Pi / Pi Durable, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent.

## What you get

- **Your subscriptions, every agent in one place.** Drive the coding agent CLIs you are already signed in to without reselling tokens.
- **Desktop, web, and mobile.** Electron desktop app, local or remote web client, and native iOS and Android apps connected to one event-sourced server.
- **Code & Chat modes plus Agent panel.** Switch between project-scoped threads and project-less Chat mode, inspect Session, Context compaction, Tools, and Tasks in the Agent panel, and choose Queue, Steer, or Interrupt-and-send delivery.
- **Unified Skills & worktree placements.** Manage skills across providers with reviewed Copy and Link placements across worktrees, plus Undo and repair.
- **Built-in Git & PR workflows.** Work in per-thread worktrees, review inline diffs, configure PR base and push remotes, then commit, push, and open pull requests directly from the thread.
- **Remote ready & self-hosted Connect.** Connect over your local network, a mesh VPN / Tailscale, or a self-hosted relay with team hosts, mobile approvals, sealed local Vault backups, and USB iPhone device panel support on macOS.
- **Safe coexistence with T3 Code.** The `kl42code` CLI and `~/.kl42code` default home leave existing `~/.t3` installations untouched until you explicitly run `kl42code migrate-from-t3 --apply`.

## Screenshots

<table>
  <tr>
    <td width="50%" align="center">
      <strong>Light mode</strong><br />
      <img src="./.github/readme/kl42-hero-light.webp" width="100%" alt="kl42 Code in light mode showing multiple projects, completed turn summary, and the Git sidebar panel" />
    </td>
    <td width="50%" align="center">
      <strong>Dark mode</strong><br />
      <img src="./.github/readme/kl42-hero-dark.webp" width="100%" alt="kl42 Code in dark mode showing multiple projects, completed turn summary, and the Git sidebar panel" />
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <strong>Built-in Git diff review</strong><br />
      <img src="./.github/readme/kl42-diff-light.webp" width="100%" alt="kl42 Code built-in Git diff viewer displaying syntax-highlighted changes in src/math.test.ts and src/math.ts" />
    </td>
    <td width="50%" align="center">
      <strong>Agent panel &amp; context controls</strong><br />
      <img src="./.github/readme/kl42-agent-panel-dark.webp" width="100%" alt="kl42 Code dark mode with expanded turn steps and the right-hand Agent panel showing Tasks, Session, Context, Compaction policy, and Stats" />
    </td>
  </tr>
</table>

<p align="center"><strong>App icon treatments</strong></p>

<p align="center">
  <img src="./assets/kl42/light/code-icon.png" width="52" height="52" alt="Light (default)" title="Light (default)" />
  &nbsp;&nbsp;
  <img src="./assets/kl42/dark/code-icon.png" width="52" height="52" alt="Dark" title="Dark" />
  &nbsp;&nbsp;
  <img src="./assets/kl42/colour/code-icon.png" width="52" height="52" alt="Colour" title="Colour" />
  &nbsp;&nbsp;
  <img src="./assets/kl42/glass/code-icon.png" width="52" height="52" alt="Glass" title="Glass" />
  &nbsp;&nbsp;
  <img src="./assets/kl42/metal/code-icon.png" width="52" height="52" alt="Metal" title="Metal" />
</p>

<p align="center"><sub>Light (default) · Dark · Colour · Glass · Metal</sub></p>

## About this fork

kl42 Code builds directly on the open-source foundation of **[T3 Code](https://github.com/pingdotgg/t3code)** (`Copyright (c) 2026 T3 Tools Inc.`).

- **Selective upstream syncs:** Maintainer-picked commits from `pingdotgg/t3code` are cherry-picked manually with `-x` and recorded against the tracked upstream baseline in [`docs/operations/ws-release.json`](./docs/operations/ws-release.json).
- **Isolated brand, CLI & data home:** kl42 Code ships under its own identity, `kl42code` CLI, `kl42code://` protocol scheme, and `~/.kl42code` default data directory while preserving compatibility for workspace package names, `t3.json`, MCP tool names, and Git refs where intentional.
- **Migration when you choose:** Hosts already running T3 Code keep `~/.t3` untouched until you opt in with `kl42code migrate-from-t3` (dry-run by default) and `--apply`.

See [kl42 Code development and releases](./docs/operations/ws-development.md) for full details on repository roles, branding flags, and release conventions.

## Build from source

Clone the repository without initializing submodules (the optional private `omp` submodule stays empty by default) and launch the kl42-branded dev server:

```bash
git clone https://github.com/kl42dev/kl42code.git
cd kl42code
vp i
T3CODE_BRAND=kl42 vp run dev
```

### Sign in to an agent

kl42 Code needs at least one installed and authenticated agent CLI — for example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. See [provider setup](./docs/user/install.md#providers) for every supported agent.

For branded release builds (`T3CODE_BRAND=kl42`), companion runtimes, and migrating from an existing `~/.t3` home, see [kl42 Code development and releases](./docs/operations/ws-development.md).

## Documentation

- [kl42 Code development and releases](./docs/operations/ws-development.md)
- [Development runbook](./docs/operations/development.md)
- [Install and first run](./docs/user/install.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Source control](./docs/user/source-control.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [Architecture overview](./docs/internals/overview.md)

[All docs](./docs/README.md) has the complete index.

## About & License

Published by Nosco d.o.o.

Licensed under the [MIT License](./LICENSE). Originally created as [T3 Code](https://github.com/pingdotgg/t3code) (`Copyright (c) 2026 T3 Tools Inc.`).
