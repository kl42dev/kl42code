# Claude

T3 Code uses Claude Code's login and configuration. Start with the default provider
for one account; [provider setup](./install.md#providers) covers installation and
shared provider settings.

## Sign in

Install Claude Code on the environment's machine, then open the Claude instance in
**Settings > Providers** and choose **Sign in**. When you are not on that machine, for
example on your phone, the sign-in page shows a code at the end. Paste it into T3 Code.
This signs in Claude Code itself, so your terminal uses the same account.

**Change account** and **Sign out** stop running threads that use this login. T3 Code
always asks before signing out. Before changing the account it asks only if threads are
running, and says how many. They stop as soon as you confirm, even if you cancel the
sign-in afterwards. Thread history is kept.

Instances with a [custom API endpoint](#use-a-custom-api-endpoint) and Kimi or GLM
presets use their own credential and offer no sign-in. If you set
`CLAUDE_CODE_OAUTH_TOKEN`, Claude Code keeps using that token, so update or remove it
where you set it instead of signing in again.

## Separate accounts or configurations

Use a separate Claude config directory for each account. This also works for named
presets that need different Claude settings or a router connection.

Keep your existing account in the default directory. Add another Claude instance in
**Settings > Providers**:

| Instance        | Binary path | CLAUDE_CONFIG_DIR path |
| --------------- | ----------- | ---------------------- |
| Claude Work     | `claude`    | Leave empty            |
| Claude Personal | `claude`    | `~/.claude_personal`   |

On mobile, tap **Add Claude account** in **Settings > Providers** and enter a name and the
config folder.

Then [sign in](#sign-in) to the new instance. To do it in a terminal instead, run this on
the environment's machine:

```bash
mkdir -p ~/.claude_personal
CLAUDE_CONFIG_DIR=~/.claude_personal claude auth login
```

An empty config-directory setting uses Claude Code's normal configuration. The
custom setting changes `CLAUDE_CONFIG_DIR`, leaving `HOME` and the system keychain
location intact. Use the same variable for the login command. Setting `HOME`
instead can put credentials where this provider will not find them.

Check the account reported in provider settings after signing in. Existing
threads can switch only between Claude instances with the same config directory.
Separate account directories stay isolated, including their local conversation
state. Claude does not have Codex's shared-home and shadow-home arrangement.

File paths in the `--settings` and `--append-system-prompt-file` launch arguments
can start with `~` for the home directory of the machine running T3 Code. Any
other relative path is read from the thread's project folder, or its worktree.

Claude Code's verbose mode can stay enabled when you use Claude for text generation, including
thread titles, branch names, commit messages, and pull request descriptions. On a remote connection,
T3 Code uses the Claude configuration on the connected server.

## Use a custom API endpoint

Open a Claude instance in **Settings > Providers**, then edit its **Endpoint**.
Enter an Anthropic-compatible base URL and choose the credential the endpoint
expects, an API key or a bearer token. T3 Code stores the credential on the
selected server. The effective endpoint line shows the hostname and which
settings supplied it.

Enable **Ignore the machine's provider variables** if the server starts T3 Code
with Anthropic or router variables that this instance should skip. The Claude
config folder and variables you set on the instance still apply. The endpoint
shows a warning if a wider setting takes precedence.

The next Claude session uses the saved settings. **Clear credential** keeps the
URL. **Clear endpoint** removes the URL and its credential so Claude uses its
usual routing with the current isolation setting.

## Use Kimi or GLM with Claude Code

In **Settings > Providers**, choose the environment that runs Claude Code and
select **Add gateway preset**. Choose Claude Code and Kimi or GLM. Enter the
vendor's coding plan key if needed, then add the preset and select it in the
model picker. The preset uses text and tools with the vendor's default
reasoning. Images and app-generated text such as review guides are unavailable.

T3 Code stores one key per vendor on the selected environment. An agent with
full access on that machine can reach the keys. Clearing a vendor's key stops
all of its presets there. Removing a preset keeps its thread history and the
shared key. After removing the vendor's last preset, you can still choose
**Clear key** under that vendor in **Gateway presets**.

## Compact long conversations

Set **Auto-compact after** in the Claude provider settings to an integer between
`100000` and `1000000`. For example, `300000` asks Claude to summarize at about
300,000 tokens. This changes when compaction happens, not the model's context
window. Leave it empty for Claude Code's default.

You can also send `/compact` in an existing conversation. Claude Code also
compacts automatically. To see context usage, see
[commands and skills](./composer.md#commands-and-skills).

When you return to a large thread after Claude's prompt cache expires, a
**Compact** chip with the thread's token count shows
next to the send button. While it is on, Enter summarizes the history first, then
sends your message. Click the chip to switch it to **Keep** and keep the full
history for that message. The mobile app shows no chip: an eligible message sent
from it summarizes first. The cache lasts about an hour on a Claude
subscription and 5 minutes with an API key, Bedrock, or Vertex. See [commands and skills](./composer.md#commands-and-skills) for using
composer commands.

**Compact idle threads** in **Settings > Providers > Advanced** controls this for threads
over 200,000 tokens. Each Claude provider's settings can override it:

- **When you return** shows the **Compact** chip described above. This is the default.
- **Before the cache expires (beta)** tries to compact an idle thread shortly before its
  prompt cache expires, while the history is still cached.
  The compaction appears in the thread as a `/compact` turn sent by T3 Code.
  If the window is missed, such as when you enable this mode after the cache has
  expired or the server restarts before compaction runs, it falls back to
  **When you return**. Switch the chip to **Keep** to keep the full history for that message.
- **Never** skips idle compaction and Claude's resume prompt. **Auto-compact after**
  still applies, and you can still compact by hand.

An effective compaction policy of **Off** skips **When you return**, **Before the cache expires**,
and Claude's resume prompt. Set a project default in **Settings > Projects** (on mobile, select
the project in **Settings > Threads**). An existing thread override can also supply **Off**.
The Agent panel can show **Saved, not applied** for Claude Code's built-in auto-compaction while
T3 Code still skips idle compaction. Manual `/compact` and **Compact now** stay available.

In the [Agent panel](./composer.md#inspect-a-threads-agent), bypass the project default with
**Provider defaults** or clear a saved **Off** override to restore eligibility when the thread
updates. Return compaction and Claude's resume prompt still follow **Compact idle threads** and
their usual eligibility rules. A timer skipped while **Off** was active stays skipped. A later
completed turn can arm a new timer. An already armed timer can still run if **Off** clears before
it comes due and the thread is still eligible for **Before the cache expires**.

## Usage limits

If your Claude subscription runs out of usage mid-turn, the thread shows which
limit was reached and the remaining wait when Claude provides a reset time.
Claude Code holds the turn until that window reopens, so it can keep showing as
working. Wait for the reset, or stop the turn and continue later. The warning's
timestamp shows when the displayed wait started.

## Steering

A steer waits until Claude finishes the tool calls it is running, then Claude reads it
in the same turn. The message shows as unread until then. If Claude drops it before
reading it, the message is sent as the next turn, after any messages queued before it.
If Claude exits or the server restarts first, the message waits in the queue in that
same place until you resume it. If you press Stop, T3 Code shows a notice with the text
of any steer Claude had not read.

## Skills

Claude skills come from the config directory's `skills` folder and the project's
`.claude/skills` folder. If both define the same name, the config-directory copy
wins. Skills disabled in Claude's settings do not appear in the composer.

Use `$` in the composer to select a skill. Enabled installed Claude plugins,
and plugins synced from your claude.ai account, also contribute skills under
names such as `plugin:review`. Skills marked `disable-model-invocation` can
still be started by you. Invoke those one per message: Claude directly runs only
the last named skill and may try to start earlier ones through its Skill tool,
which refuses skills reserved for manual invocation.

## Task lists

To show Claude task lists in the web and desktop apps, add
`CLAUDE_CODE_ENABLE_TODO_TOOLS=1` under **Variables** in the Claude instance's
**Environment** section in **Settings > Providers**. Each update shows as a Tasks
row in the thread; open it to see every step.

## Sign in to an MCP server

When an MCP server you added to Claude needs you to sign in, the thread shows a notice with
**Sign in**, once per session; on mobile, tap the notice. Approve access on the page it opens. Your
browser then goes to a page that may not load, especially when Claude runs on another machine:
copy that page's address, paste it into T3 Code, and choose **Finish sign-in**. Claude keeps the
sign-in and reconnects the server. Connectors you added on claude.ai are signed in on claude.ai,
so T3 Code doesn't ask about them. Signing in needs permission to manage providers.

## Claude in Chrome

Claude threads can use the Claude in Chrome extension, which works in your own
Chrome with its sign-ins. T3 Code sessions load it only when asked: add `--chrome`
to **Launch arguments** in the Claude instance's settings in **Settings > Providers**.
It applies to sessions that start after you save. Set up the extension as you would
for Claude Code first; see Claude Code's [Chrome guide](https://code.claude.com/docs/en/chrome).

The instance must be signed in with `/login` on a direct Anthropic plan. Instances
that use an API key or a `claude setup-token` token don't get it, even with
`--chrome`, and neither do third-party providers such as Amazon Bedrock. Claude Code
doesn't support it in WSL.

## OpenRouter

Create a Claude instance with its own config directory, such as
`~/.claude_openrouter`, and keep **Binary path** set to `claude`. In **Endpoint**,
use `https://openrouter.ai/api` as the base URL and save your OpenRouter API key
as a **Bearer token**.

Select the model you want in T3 Code. For an OpenRouter model outside the built-in
list, open that Claude instance in **Settings > Providers** and add its full model
ID with **Add custom model**. Then select it in the chat model picker.
`ANTHROPIC_DEFAULT_*_MODEL` variables map Claude Code aliases such as `sonnet`; they
do not replace the explicit model ID selected in T3 Code. Custom models may have
fewer effort, thinking, or context controls than built-in models.

Verify the model used in OpenRouter's activity dashboard. For current compatibility
requirements, use the
[OpenRouter Claude Code guide](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration).

## Other routers

A local router uses an ordinary Claude provider instance. Give it a separate
config directory and set the router's URL and credential in the instance's
**Endpoint** settings. The router must run where the environment
can reach it. Follow the [Claude Code Router instructions](https://github.com/musistudio/claude-code-router)
for its installation and routing configuration.
