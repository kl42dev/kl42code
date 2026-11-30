# Messages and context

Give the agent a task in the composer. Add files, quote a previous response, or
include a skill when the task needs more context.

Messages can contain up to 120,000 characters. Longer drafts stay in the composer
so you can shorten them or split them into several messages.

Pasting 32 KiB or more of text adds that fragment as a text-file attachment so
the agent can inspect it without filling the model context. A smaller paste also
becomes an attachment when inserting it would exceed the message limit. On a
hardware keyboard, use `Cmd+Shift+V` on Apple devices or `Ctrl+Shift+V` elsewhere
to keep a large paste editable in the composer instead.

## Formatting

The composer writes Markdown and shows it styled as you type. When your cursor
is on styled text, its Markdown shows instead, such as `**bold**`, and the
markers edit like any other text: delete them to remove the style, or change
`**` to `*` for italic. The style updates when your cursor leaves. To write
plain Markdown with no styling, turn off **Settings → Chat → Rich text
composer**. Lines starting with `- `, `1. `, `- [ ] `, `> `, `# ` or `---`
become lists, task lists, quotes, headings and rules; ` ``` ` followed by Enter
opens a code block. What you typed is what the agent receives, markers and
numbering included, and `#1234` without a space still looks up a pull request.

Some styled text containing or touching literal Markdown characters, such as a
bold `path\` or `2*3`, keeps its styling without showing markers. Use formatting
shortcuts or turn off rich text to edit the formatting of those ranges.

Enter sends. In a list or quote, **Shift+Enter** continues it, and Shift+Enter
on an empty line moves out one level, then leaves it; **Tab** nests a list item
under the one above and **Shift+Tab** moves it back out. In a code block, Enter
starts a new line at the current indentation, **Tab** and **Shift+Tab** indent
the selected lines, and a closing ` ``` ` followed by Enter, or two blank lines
at the end, leave the block. **Backspace** at the start of a code block turns it
back into plain lines. Choose the language in a code block's corner to change
it. Very large code blocks are shown without syntax highlighting.

## Attach files

Attach up to 100 files per message. Each image can be up to 10 MiB, with at most
80 MiB of images in one message. Other files, including videos, can be up to
50 MiB each, subject to the environment's upload support and limit. The agent
receives them on the environment's machine. Provider and model limits still
apply, including images already in the conversation. A video attachment gives
the agent a file path; only [Antigravity](./providers-antigravity.md#skills-and-attachments)
sends supported videos to Gemini models as video.

If the provider refuses an image, the conversation shows why the message could
not be sent. Convert an unsupported format to PNG or JPEG, reattach an
unreadable image, or reduce the size or number of images before resending.
OpenCode 2 requires a server started by T3 Code to receive image attachments.

Uploads begin when you add an attachment. All uploads must finish before the
message can send. Retry or remove a failed upload. On web and desktop, reloading
before an upload finishes requires you to attach that file again.

You can drag or paste images into the web or desktop composer. HEIC and HEIF
photos are converted to JPEG there and when selected from the mobile photo
library; photos over the image limit are also resized to fit. On mobile, you can
also send files to T3 Code through another app's system share sheet.
On Android, you can also drag images from another app into the message input
in split screen.

See [images and videos](#images-and-videos-in-messages) for previewing and saving media.

## Send while the agent is working

On web and desktop, choose **Settings → Chat → Follow-up behavior** to set your default action
while a turn is running. **Queue** sends after the current turn finishes, and **Steer** sends into
the running turn. **Interrupt and send** stops the agent's current work, including work it runs in
the background, and sends your message now. A delayed interrupt is queued if the run or its attempt
has changed. Queued messages are saved on the server and can be edited or removed before they send.

**Stop** stays beside the send control during a run. When more than one delivery mode is available,
use the chevron or search for **Delivery mode** in the command palette. The choice applies to this
thread on this client. Pick your default to return to the setting. You can assign a shortcut to
**Composer: Delivery Mode** in **Settings → Keybindings** on a server that supports it.

Use the alternate shortcut to queue one message when the active mode is Steer or Interrupt and send,
or to steer one message from Queue when the running turn can take it. **Mod** is **Cmd** on macOS
and **Ctrl** on Windows and Linux.

| Send shortcut preference        | Send with the active mode                      | Alternate for one message                                |
| ------------------------------- | ---------------------------------------------- | -------------------------------------------------------- |
| Enter                           | Enter                                          | Mod+Enter                                                |
| Mod+Enter for multiline prompts | Enter on one line, Mod+Enter on multiple lines | Mod+Enter on one line, Mod+Shift+Enter on multiple lines |
| Mod+Enter                       | Mod+Enter                                      | Mod+Shift+Enter                                          |

A pending approval owns the send control. Approve, decline, or use the displayed feedback or
redirect action. Delivery choices and the alternate shortcut return when the request clears.
Standalone `/compact` and `/logout` run after the current turn. A fresh session or a Build/Plan
change also needs its own turn. Other slash commands such as `/context` can use Interrupt and send
when that option is available.

Use `Cmd+Shift+Enter` on macOS or `Ctrl+Shift+Enter` on Windows and Linux to send
the oldest queued message as a steer. This leaves the current draft intact and
requires an active turn that supports steering. If that shortcut sends the opposite
action for your draft, move focus outside the composer to steer the queued message. Change
`thread.steerQueuedMessage` in **Settings → Keybindings** to use another shortcut. To make
`Cmd+Enter` or `Ctrl+Enter` steer the oldest queued message when the composer is empty, add
this rule to your [keybindings file](keybindings.md#edit-the-configuration-file):

```json
{
  "key": "mod+enter",
  "command": "thread.steerQueuedMessage",
  "when": "composerFocus && turnRunning && composerEmpty"
}
```

Press `Option+Up` on macOS or `Alt+Up` on Windows and Linux with the cursor at the
start of the composer to edit the most recently queued message. Change
`thread.editQueuedMessage` to use another shortcut.

Mobile has the same three choices under **Settings → Chat**. While a turn is
running the send button shows which action it will take. A long-press choice applies to that
message, and the next mobile send follows the global setting. From a hardware keyboard,
`Cmd+Return` (`Ctrl+Return` on Android) alternates when Return sends. When Return inserts a new
line, `Cmd+Return` (`Ctrl+Return`) sends and adding Shift alternates. The menu offers **Steer now**
when the running turn can take the draft as steering input.

## Queue messages offline on mobile

Mobile keeps local copies of draft attachments, so you can preview them and queue
messages while disconnected. Uploads resume when you reconnect. Drafts and queued
messages survive app restarts. Signing out of T3 Connect keeps that work on your
device until you sign back into the same account.

## Custom models

On web and desktop, use Settings → Providers → **Models** to add an unlisted model with a custom
name and options. Only options supported by the provider integration affect turns. Antigravity
uses its account catalog and does not support custom models.

To rename a built-in model on every client, edit the server's `settings.json` in its `userdata`
directory. Add a custom model entry with the built-in model ID and a new name under that provider
instance:

```json
{
  "providerInstances": {
    "codex": {
      "driver": "codex",
      "config": { "customModels": [{ "slug": "gpt-5.5", "name": "Team GPT" }] }
    }
  }
}
```

## Model defaults

T3 Code remembers your provider, model, and model options for new threads. A
project's configured model takes precedence; resetting that project setting
returns to the remembered selection.

Leaving reasoning level or service tier unset uses the provider's own configuration.

## Quote an assistant response

On web and desktop, select text within one assistant response and choose
**Cite in composer**. You can add a comment about the quote and write instructions
around it.

Select the quote in a draft or sent message to return to its source. If the source
is unavailable or has changed, the saved quote remains readable.

The chip shows your comment when it has one, or a short quote preview otherwise. Use the pencil
button to add or change the comment. To remove the citation, place the caret beside its chip and
delete it like other inline context. Copying, reloading, and restoring a
[stashed prompt](#prompt-stash) keep each comment
with its quote, and sending tells the agent which words were quoted and which comment you wrote.
The quoted text and comment count toward the message limit.

On mobile, long-press an assistant response, adjust the text selection, and choose
**Cite** to insert a quote at the composer cursor. If the passage appears more than
once in that section, choose its source occurrence. Select more surrounding text
if a short passage appears too often. Tap a quote in a draft to add
or edit its comment, or to remove it. To open the source message, tap a quote in
a draft or sent message, then choose **Go to message**.

## Recall a sent prompt

Press `ArrowUp` in an empty composer to bring back the last prompt you sent in this thread. Press
`ArrowUp` again to go further back, and `ArrowDown` to come forward. Moving forward past the newest
prompt clears the composer. Recall walks the prompts loaded in the thread. Attachments, terminal
context, and other extras from the original message are not restored, only the text you typed. A
composer that holds an attachment or a picked element does not count as empty.

When the composer has text, the arrow keys move the caret as usual. Recall takes over only while
the text is an unedited recalled prompt, with the caret on the first visual line for `ArrowUp` or
the last visual line for `ArrowDown`, counting wrapped lines. Editing a recalled prompt turns it
into a normal draft.

## Suggested next prompt

Turn on **Suggest next prompt** in Settings > Labs. After a Claude or Codex turn completes, the
empty composer shows a predicted next message. Press `Tab` to fill it in, then edit or send it, or
press `Escape` to dismiss it. Each suggestion is one extra request that reuses the turn's prompt
cache, so it uses a little of your plan's usage. Claude skips suggestions on the first turn of a
thread and near usage limits. Codex needs version 0.165 or later; if T3 Code manages
Codex, update it in Settings > Providers. Codex follows a change to the setting at once; open Claude
threads follow it after they restart. Suggestions show on web and desktop.

## Edit an earlier prompt

On web and desktop, choose **Edit from here** beneath a sent message to rewind
the conversation to before that message. Choose **Revert and keep changes** to
leave workspace files as they are, or **Revert files too** to put the workspace back
to its checkpoint from before that message. That also undoes edits you made yourself.
File restore is only offered for threads running in a worktree, and it is
refused when another thread or agent session also uses that directory, a folder
inside it, or a folder that contains it, since
restoring would erase their changes. Completed subagents belonging to the reverting
thread do not block restoring that same worktree, provided they have no queued or
active work, pending requests, or background tasks. A thread that works in the project
directory rewinds the conversation only. The selected prompt and its attachments return to the composer for editing and
resending. Any unsent draft stays above the restored prompt.

This removes the selected message and later conversation from the active thread
and provider history. It does not undo external actions or separate provider
memory. The action is available only when the provider supports rewind.

## Prompt stash

On web and desktop, press `Cmd+S` on macOS or `Ctrl+S` on Windows and Linux to save
the current prompt and its attachments for later. Wait for uploads to finish first.
With an empty composer, the same shortcut restores a single stash or opens the
stash menu when there are several.

Stashes containing uploaded files must be restored in their original environment.
Those files are retained for 24 hours. After an upload expires, restore the prompt
and use **Attach again** or remove the missing file before sending.

## Voice input on web and desktop

Use the composer's microphone or `mod+shift+d` to dictate into your draft. Audio
is transcribed on an environment you choose in **Settings → Voice**, or on the Mac
with Apple Speech in the macOS desktop app; nothing is sent until you choose one.
See [Voice input](./voice-input.md).

## Voice input on mobile

Use the composer's microphone to record, then confirm to transcribe. Text is
inserted where your selection was when recording started, ready for you to review
and edit before sending.

By default, audio stays on the phone. Local transcription needs a supported iPhone
with iOS 26 or later, or Android 12 or later with compatible Google speech services.
To use a paired environment instead, open **Settings → Voice → Transcribe on**,
choose the environment, and confirm. Finished recordings go only to that environment,
even when a draft belongs to another one. This also works on phones without local
speech recognition. If the chosen environment disconnects, dictation stops; it never
switches hosts. Choose **This device** to revoke access and discard pending audio.
For [cloud dictation](./voice-input.md#choose-where-audio-goes), open **Cloud providers**
under the environment in **Settings → Voice** and confirm which provider may receive recordings.
On Android, keep T3 Code open while recording and transcribing.

On-device dictation may need a network connection to download a speech model the
first time. After that it works offline for that language. iPhone dictates in the
first of your preferred languages (**Settings → General → Language & Region**)
that Apple’s speech model supports. If none is supported, it tries the app’s
language. Android transcribes on the device while you
record and finishes after you stop. Recordings can be up to five
minutes long. Canceling or an audio interruption discards the recording and
preserves your existing draft. Navigating to another screen keeps dictation active;
use the floating controls to finish or cancel. While recording, the screen stays
awake; it can sleep normally once recording stops.

Choose a preferred order in **Settings → Voice**. Voice input requests the first
connected microphone in the list. The list mixes kinds (built-in, other wired, other
Bluetooth, and CarPlay on iOS) with wired and Bluetooth devices you have dictated
with, listed by name. Drag to rank them together:
for example, put **Other Bluetooth** above your AirPods so a new headset is preferred
while the AirPods microphone stays low. By default, CarPlay comes after the built-in
microphone on iOS. Swipe a device left to forget it. Android may use another input
when the preferred microphone cannot be routed. Devices with the same name may share
a saved preference, but simultaneous same-name inputs remain separately selectable.

T3 Code deletes the temporary recording from your phone after transcription or
cancellation. The transcript stays in your draft until you send the message to the agent.

## Stop work on another environment

When a parent thread only has work delegated to another environment, **Stop** can
cancel remote work that has not started yet. Check the result in the composer. If
the composer says there is also local work, press **Stop** again to stop it here.

An unverified result means T3 Code could not confirm that the work stopped. If
the result offers **Open the child thread to stop it there**, follow that link to
the child. From a read-only linked view, choose **Connect to interact** first.

## Queued messages

On web and desktop, **Stop** stays visible beside the send button while the agent is working. The
send button shows your active [Follow-up behavior](#send-while-the-agent-is-working) — a queue
icon for Queue, a steer arrow for Steer, or a restart arrow for Interrupt and send — with a menu to
switch the mode for this thread. Click it or press your send shortcut to use that action. Hold
`Cmd` on macOS or `Ctrl` on Windows and Linux to switch the button for one message, then click, or
use the alternate-action shortcut described above.

On web and desktop, queued messages appear at the end of the thread as dashed messages that have
not been sent yet. On mobile they appear above the composer. Each shows its text and any attached
images. **Send now** sends a message right away, into the running turn if there is one. While a
turn runs, a slash command moves to the front of the queue instead. You can also edit or
remove it.

If you stop the agent or the server restarts, queued messages keep their order and are held.
Press **Resume** in an empty composer to continue. For stopped runs and usage limits,
this uses the provider's native continuation without sending a new prompt. If the provider
does not support it, send a message to continue instead. If the original request never reached
the provider, Resume sends that request again.

Sending a new message also resumes the queue, unless it steers a turn that is already
running. You can edit or remove held messages without starting them.

The pencil on a queued message opens it in the composer for editing. The original message
stays in the queue until you save, and it is highlighted while you edit. The message's
attachments appear above the text with a remove control, and new images can be added the usual way.
The checkmark saves the queued message in place; **Cancel** next to it leaves it unchanged. Whatever
you had typed in the composer before starting the edit is restored afterwards. If the queued
message starts or is removed while you are editing, the edit ends: changed content moves into the
composer when it is empty, and is discarded otherwise.

## Commands and skills

Type `/` for commands or `$` to add a skill from the selected environment and
provider. On mobile, both are also available before starting a thread on
**New task**.

The slash menu also includes skills unless you turn off **Settings → Chat →
Show skills in slash menu**, under Advanced. Only skills enabled for the provider are listed.

After you add or change skills, plugins, or MCP servers, use **Restart agent
session** in the command palette on web and desktop. The conversation continues,
and your next message starts the agent again with the new setup.

Provider commands must start the message to run. T3 Code commands such as
`/model` and `/plan`, and skill mentions, work on any line.

Send `/compact` in an existing conversation to reduce context usage when the
provider supports it.

Send `/clear` on its own, or pick it from the slash menu, to start a fresh session
in the same thread. Your next message goes to a new provider session that doesn't see the
earlier messages, and the thread marks where it began with **New session**.
Earlier messages and diffs stay in the thread. Dismiss the notice above the
composer to keep the current session instead.

On web and desktop, turn on **Context window** in **Settings → Appearance →
Thread details** to see context usage in the thread details card. It appears
once the provider reports usage.

Claude instances can also compact idle threads for you. See
[compact long conversations](./providers-claude.md#compact-long-conversations).

## Inspect a thread's agent

On web and desktop, pick **Agent** from the right panel's add menu or search for **Open agent
panel**, **context policy**, or **tools** in the command palette. Where the server supports Tasks,
you can also choose **Tasks** in the thread header or search for **Tasks**. Assign a shortcut in
**Settings → Keybindings**. On mobile, choose **Open agent panel** from the thread header. The
inspector opens beside the conversation on wide screens and in a sheet on narrower screens.

**Tasks** appears at the top of the panel when the server supports it. Where a row offers an
action, use it to cancel work that has not started, remove a queued message, stop watching a pull
request, or pause or resume a schedule. To stop a turn that is running, use **Stop** in the
composer. **Stop all** acts immediately on the work in its preview and puts waiting messages on
hold. Use **Resume queue** to send those messages when you’re ready. Check **Recent stops** for
results. Linked previews show the task list in read-only mode.

**Session** shows the environment, provider account, model, and native session ID. **Context**
shows the window, compaction policy, and last compaction when the provider reports them. **Compact
now** sends `/compact` to the current session and keeps your draft. You can set a default
compaction policy per project in **Settings → Projects** (on mobile, select a project in
**Settings → Threads**) and override or bypass it for a thread in the Agent panel when the
thread's provider supports it. Saved policies show whether they are **Applied** or **Saved, not
applied** along with the reason (for example, when a provider or model version does not yet
support custom compaction thresholds). On Claude threads, an effective **Off** policy (such as an inherited project default) still skips
T3 Code's idle compaction and Claude's resume prompt even when native **Off** shows as **Saved,
not applied** (see [compact long conversations](./providers-claude.md#compact-long-conversations)).
A linked preview shows the saved policy with status
unknown; open the thread directly on its owning environment to see whether it applies or to edit it.
**Stats** shows recorded totals and the last finished
turn. Costs stay in their reported currencies, and T3 labels its own estimates. A total marked
**At least** excludes finished turns whose costs are unknown.

**Tools** starts collapsed at the bottom of the Agent panel and is read-only. Expand it on a direct
thread to inspect the thread's T3 tool groups, active tool connection, capability access, catalog
mode, and—over a direct connection with full access—observed provider tools, provider MCP servers,
and extensions. Choose **Refresh** to take a fresh sample. On a linked thread, **Tools** shows only
the linked policy summary when available, or marks settings unknown when none is present; open the
thread on its owning environment to inspect full details. Tool settings apply to new calls—the agent
may still display an older list—and provider tools, shell commands, and independently configured
MCP servers keep their own permissions.

## Active prompts

Turn on **Active prompts** in Settings > Labs to keep a skill's instructions in force for a whole
thread instead of adding it to one message. On web and desktop, open **Active prompts** in the
thread details panel; on mobile, tap the pin button in the thread's top bar. The manager lists the
skills of every enabled provider on the environment, with the providers that list each one. Flip a
skill's switch to turn it on or off for the thread; that never deletes the skill. A skill the
thread's provider does not list still applies when another enabled provider lists it with a
readable file: T3 Code reads that copy, preferring a personal copy over a project one so a
repository cannot replace a skill you keep yourself, and marks it **Delivered by T3**. Skills a
provider provides without a file, such as OMP's or an ACP agent's own, do not transfer. A skill no
provider lists, or one the thread's provider has turned off (shown as **Off**), is skipped until it
is available again. Select a skill to read the instructions a turn receives; when providers list
different files under the same name, pick the copy to read or change. Viewing another copy does not
change which one a turn receives. If a provider's list could not be read in time or is out of date,
the manager says so; **Refresh** rereads every provider's list. You can edit or delete a
`SKILL.md` in the selected project or your personal folders; built-in, system, Library and linked
skills from elsewhere are read-only, and a file over 128 KB is shown cut and read-only. If the file
changed or the name now leads to another file since you opened it, the save or delete is refused
and the manager shows the current file. **New** asks for the provider and the location,
creates a project or personal skill for Claude, Codex, Cursor, fx, Antigravity or OpenCode under the
name that provider lists, and turns it on once it lists it. Other providers' skills can be listed
and turned on but not created here.

On **This thread**, open a section under **T3** to read the built-in instructions for the running
session or preview what the next session will get. These instructions are read-only. **Agent browser
access**, **Device hub**, and **Agent device access** can affect which sections apply, and **Linked
environments** changes the content of **Threads and environments**.

You can also set default active prompts for a project or the whole environment from the manager's
scope tabs or from Settings, which needs one environment or project checkout selected. Threads
inherit those defaults until you customize them, and **Reset to defaults** returns a thread to them.
A change applies from the thread's next turn; a message you send to steer a turn that is still
running does not pick it up. Work the agent continues on its own, for example after a background
task, picks up a change only from your next message: Claude, Grok, Kiro, fx, Antigravity, ACP
Registry agents and Muse Code keep the earlier active prompts, and OMP and Pi may continue without
them. Pins belong to the thread, so switching provider keeps them, and a skill the new provider
doesn't list is delivered from another provider's copy. A fork keeps the pins of the thread it came
from. Turning the setting off keeps each thread's pins and tells the agent that earlier active
prompts no longer apply. Agents can read and set a thread's pins with `t3_thread_configure`.

## Plan mode

When the provider supports it, the composer shows a **Build**/**Plan** switch.
In Plan mode the agent plans instead of editing. Click the switch, press
**Shift+Tab** on web and desktop, or pick `/plan` or `/default` from the slash menu. On mobile, tap
the switch beside the model. Your next message saves the mode on the thread, on
every device, until you switch back. Each message runs in the mode it was sent in,
so a message in a different mode waits for its own turn instead of joining a
running one.

## Goals

With Codex, Claude, and OpenCode 2.2.5 or later, send `/goal` followed by what "done" means, for example
`/goal all tests in packages/api pass`. The agent keeps working across turns
until it judges the goal met. The thread shows **Goal** while it works, and a
line at the end of the thread (above the composer on mobile) shows the goal and
its progress.

- `/goal` alone shows the current goal. `/goal clear` removes it.
- Codex and OpenCode also support `/goal pause` and `/goal resume`. Stopping
  their goal pauses it. Codex also pauses when its work ends without meeting the goal.
- Stopping Claude ends the current turn, but the goal stays set. Claude checks it
  again at the end of your next message.
- Sending a new goal, or `/goal resume`, while the agent works stops the current
  turn and starts the goal, unless you queue it. `/goal clear` and `/goal pause`
  stop the turn only when it is working on the goal. Other goal commands wait for
  the turn to end.

## Context in your message

Context you attach lands where your cursor is, as a chip inside your text: a terminal excerpt,
a review comment from a diff or file, a preview annotation, or a file. You can type before and
after a chip, move it by cutting and pasting, and delete it like a character. Hover a chip for
its brief details. Select a terminal excerpt to open its captured output, or select a review
comment, picked element, or preview annotation to open its full details. Chips read as "Terminal
excerpt, Terminal 1 lines 3-4" and similar to screen readers.

A pull request appears as its icon and number. Its color reflects whether it was open, draft,
merged, or closed when it was attached. Select it to inspect the captured title and branches,
then choose **Open pull request** to visit the pull request. On web and desktop, type `#` to browse the newest
pull requests in the current project's repository. Pull requests linked to the thread are included
from any repository and listed first, after any exact number match. Continue typing digits to filter the recent list
by any part of its pull request numbers. A complete number is also resolved directly, even when that
pull request is older than the recent list. Type a single word after `#` to search pull requests in
the repository by text. Choose a result to insert it as a chip.

Another thread can be context too. Type `@` followed by part of its title to pick one from
the same server, or from a machine it links to while the Linked environments beta is on; those
show the machine's name. On web and desktop you can also drag a thread out of the sidebar and
drop it on the composer; a multi-selection drops together. On any client, **Copy thread** copies a
link to the thread that pastes into a composer as its chip. The chip shows the thread's
current title and opens it when selected. Your prompt only carries a reference: the agent reads the thread's
history on demand, so attaching a long thread costs nothing until the agent looks. Attaching a
thread does not change it, and the agent cannot send messages to it unless you ask.

A thread from a linked machine, picked, pasted or dropped, stays a reference that the agent reads
on that machine. A pasted link to a thread on any other machine stays a link. Dropping a thread
from any other environment attaches a saved transcript file. The source
environment must be connected and up to date. The transcript includes the visible history and
saved text context at the time of the drop; later messages and the contents of attached files
are not copied. The agent can read the saved transcript after the source disconnects. Normal
file attachment limits apply.

Type `@` and part of a model or provider name, such as `@opus`, to name that model for the
agent, for example when delegating. It does not change the thread's model. Join words with
`:`, `/` or `-`, as in `@opus:opencode`.

Images keep their thumbnail shelf above the text and also get a chip at your cursor, so you can
say exactly which image you mean. Deleting an image chip leaves the image on the shelf; removing
the thumbnail asks first when the image is still mentioned in your text, then removes both. Files
exist only as chips: deleting a file's last chip removes the file from the message.

Copy text that holds chips and paste it into another draft, in the same thread or another one,
and the chips come along with what they point to. Images and files are fetched again from the
environment they came from; while that happens the chip shows a dashed outline, and if it cannot
complete T3 Code tells you and leaves the chip for you to remove or replace. A chip whose
context is no longer available shows the same dashed outline; hover it for what to do.

Copying a message with the copy button, or copying text out of it, gives other apps readable
Markdown with a link in place of each chip. Older messages that were sent before chips still
show their context. Stashing a prompt keeps its chips and what they point to; restoring brings
them back.

On mobile, tap a chip to inspect its content. File references open the current file; attached
files show the copy that was attached to the message.

## Attached files

Select a file chip in your draft or a sent message to preview it. Code and JSON use syntax
highlighting; Markdown, HTML, CSV, and TSV offer rendered and raw views. Audio files have
playback controls. Large text files show a limited preview; save the file to read it in full.

On web and desktop, files open beside the conversation with the same controls as a workspace
file: a header row with the view toggle, **Copy contents** and **Save file**. On mobile, documents
open in the same file screen as workspace files; its menu holds **Copy contents**, **Save or
share** and **Open in file viewer**. Pictures, videos and PDFs keep their native viewers, and
other document formats such as Word or Pages open in the device's own viewer when it has one.
If nothing on the device can show a format, save or share it to open it elsewhere. A ZIP up to
50 MB opens as a folder list on every surface; on mobile, select a file inside it to preview,
save, or add it to chat.

## Images and videos in messages

Select an image or video attachment or link to preview it. Playback support depends
on your browser or device; save an unsupported video to open it in another app.

On web and desktop, right-click media to save it or copy its path or URL. On mobile,
touch and hold an image or video thumbnail and choose **Save or share**. On iOS,
return to the thumbnail to open this menu after watching a full-screen video.

File links refer to the environment's machine, including when you connect remotely.
Previews use the original file, even outside the workspace. Moving or deleting it
can break the preview, so save a copy if you need to keep it.

Images attached to chat and supported images returned as tool previews remain
available to open or save. T3 Code strips other inline image data from new
tool activity and provider error details in thread history. To keep an image
from a tool that offers no preview, have the agent save it to a file and share a link.

## Files outside the workspace

Follow an agent's file link to read a report or other file outside the workspace.
These files open read-only. An HTML file outside the workspace cannot load scripts,
styles, or images from neighboring files.

## HTML and PDF files in the file viewer

On web and desktop, HTML and PDF files open as rendered pages. Switch an HTML
file to source view to read its markup; a link to a specific line opens source
automatically. HTML previews cannot access your T3 Code session.

The file viewer recognizes images, HTML, and PDF files by their filename extension,
including filenames or folders containing `#` or `?`.

On mobile, select a PDF attachment or link to open it. iOS uses the native viewer;
Android opens a compatible installed file viewer.
