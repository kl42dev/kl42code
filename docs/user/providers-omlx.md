# oMLX

T3 Code connects to an [oMLX](https://omlx.ai) server on Apple Silicon and runs coding sessions through the Claude Code CLI over oMLX's Anthropic-compatible `/v1/messages` API. Text generation (thread titles, branch names, commit messages, and pull request descriptions) calls oMLX's `/v1/chat/completions` endpoint directly.

## Set up oMLX

1. Install and start [oMLX](https://github.com/jundot/omlx) on your Apple Silicon Mac, and download at least one chat model.
2. Install [Claude Code](https://claude.com/product/claude-code) on the machine running the T3 Code server. A Claude account or Anthropic API key is not required for oMLX instances.
3. Open **Settings → Providers**, enable **oMLX**, check **Server URL**, and refresh.

If Claude Code is not on the server's `PATH`, set **Claude binary path** in the oMLX provider settings.

## Connect from other computers (Mac Studio / LAN / Tailscale)

Because **Server URL** can point to any HTTP or HTTPS endpoint reachable from the T3 Code server, you can run oMLX on a Mac Studio and use it from laptops or other machines:

1. On the Mac running oMLX, bind oMLX to a reachable interface (for example `0.0.0.0` or your Tailscale IP) and configure an oMLX API key if the server is exposed on a shared network.
2. On another computer running T3 Code, set **Server URL** in **Settings → Providers → oMLX** to your Mac's address, such as `http://mac-studio.local:8000` or `http://100.x.y.z:8000`, and enter the **API key** if enabled.
3. You can also add multiple oMLX provider instances (for example, **oMLX Studio** and **oMLX Local**) with separate URLs and keys.

Alternatively, run the T3 Code server on the Mac Studio with oMLX at `http://127.0.0.1:8000` and connect to that environment from other computers or mobile through [remote access](./remote-access.md).

## Model discovery and Admin API

On refresh, T3 Code lists chat models from `/v1/models` and also queries oMLX's Admin API (`/admin/api/server-info`, `/admin/api/models`, and `/admin/api/stats`) when available:

- Models currently loaded in unified memory appear under **Loaded** in the model picker; unloaded models on disk appear under **Available**.
- Embedding, reranker, and audio-only models reported by the Admin API are excluded from the chat picker.
- The provider card displays the oMLX server version, loaded model count, RAM usage, and SSD KV cache size.
- If the Admin API is disabled or requires separate access, T3 Code falls back to `/v1/models` automatically.

## Subagent and tier models

By default, T3 Code routes Claude Code's internal tier aliases (`ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL`, and `CLAUDE_CODE_SUBAGENT_MODEL`) to whichever oMLX model you selected for the thread. To send faster helper or subagent calls to a smaller model on your oMLX server, set `ANTHROPIC_DEFAULT_HAIKU_MODEL` or `CLAUDE_CODE_SUBAGENT_MODEL` under **Environment** in the oMLX provider instance settings.
