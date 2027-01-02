# Settings and project overrides

On web and desktop, the "Applying settings for …" sentence at the top of Settings pages picks
the project and environment a change applies to. Pages that only hold device preferences, such as
Appearance, don't show it. They start at **All projects** and **All environments**
and stay selected as you move between categories or search for a setting.

Preferences saved on this device, such as appearance, confirmations and browser profiles, ignore
the environment selection. On the Browser page they are read-only while a project is selected,
though profiles can still be added, renamed and removed. Everything else is stored on a server.
Choose one environment to edit its settings, or leave **All environments** to edit every connected
environment at once. Offline environments keep their current values; this is a bulk edit, not a
synced global default.

Choose a project to override settings for it on the selected environments. A layers icon beside
each server row's title shows where the value comes from: the built-in default, the environment,
or a project override. Click it to see that chain on every selected environment. An override can
be reset to inherit again. Settings that cannot be overridden by a project are shown read-only
while a project is selected.

When the selected environments disagree, the control shows **Mixed** in place of a value and the
layers icon turns amber. Picking a value applies it to every selected environment.

Changing an environment value never touches a project's own override. When projects override the
setting you are editing, the layers icon counts them and the chain lists each one with its value:
click a project to jump to it, or **Reset all** to make those projects follow the environment
again.

Providers and diagnostics are per machine: they show one environment at a time, the primary
one until you pick another. Every other setting fans out to the selection.

With a project selected, a provider's switch in **Settings → Providers** turns it on or off for
that project only, in either direction: a provider off on the machine can be used in one project,
and one on everywhere can be kept out of another. That project's model pickers follow the switch,
and no new turn there can start on a provider it turned off, including queued messages and
follow-ups from delegated tasks. A turn already running when the switch flips finishes. A delegated
task's result still lands in its parent thread, which sees it on its next turn. Reset returns the project to the
machine's setting. Every other provider setting stays per machine.

On mobile, open **Settings** and use the filter in its header to choose connected environments
and a project. The filter stays available in server-setting pages. With **All projects** selected,
the server-setting pages, such as Threads, Source control & issues and Worktrees, edit the selected
environments' defaults. Choosing a project edits its overrides on the selected
environments. Use **Use defaults** in a page to remove that page's project overrides.
Open **Settings → Projects** to rename the project across its selected
connected checkouts and see where those checkouts live.
Settings that are environment-wide stay read-only while a project is selected. When selected
targets disagree, a control shows **Mixed** until you choose one value. Appearance, keyboard,
and other phone-only settings ignore the filter.

To change the settings of the project a thread belongs to, select the project row at the top of
the thread details card or **Project settings** in the thread's menu on web and desktop. On iOS,
choose **Project → Project settings** in the thread's top bar; on Android, it is in the top bar's
**More actions** menu. Settings opens on the thread's own checkout and environment, even when other
projects share its name or the project has another checkout on the same machine. On mobile, choose
**Show all checkouts** to see the whole project; changing the filter also leaves the checkout.

## Projects with several repositories

A project covers every repository inside its folder, and any folder you add under **Settings →
Projects → Repositories**; see [Projects with several repositories](multi-repo-projects.md).

## Pin and archive projects

Pinned projects come first in the project pickers: the project picker on a new thread, the
new-thread list, the command palette, the sidebar project filter, and mobile. In the boring sidebar, pinned projects get the top
folders, even with no active threads. Pin or unpin a project from its row in any of those lists,
or press the thread pin shortcut (`mod+shift+p` by default) on the highlighted row. **Pin
project** in the command palette and **Settings → Projects** work too. A list keeps its order
while it is open, so a new pin moves up the next time you open it.

Archive a project you are done with in **Settings → Projects**. It leaves the project pickers.
Its threads, settings, and files stay as they are, and archived projects still show in the
Settings project list, marked **Archived**. Choose one there and select **Unarchive** to bring it
back. On mobile, both are in **Settings → Projects → Organize**.

A project on several machines must have every machine connected to pin or archive it.

## Snooze a project

To quiet a whole project for a while, open **Settings → Projects** and pick a time under **Snooze**,
or **Indefinitely** to keep it quiet until you wake it. On mobile, use **Settings → Projects →
Organize → Snooze project**.

Agents keep working in a snoozed project, but you get no completion notifications from it, and its
threads do not settle on their own. A thread that needs your approval or an answer still notifies
you. The project wakes at the time you chose, when you start a thread in it or send a message to
one, or when you choose **Wake project** there or above the composer of one of its threads.

On several machines, snoozing applies to the ones that are connected.
Starting a thread or sending a message wakes the project only on that thread's machine, while
**Wake project** wakes it on every connected machine where you are allowed to change the project. If
one of them fails to wake, choose **Wake project** in the project's settings to try it again.

## Worktree branch names

In **Settings → Worktrees → Worktree branch naming**, choose a static prefix,
a model-selected semantic prefix such as `feat/` or `fix/`, or custom instructions
for the complete name. The static prefix defaults to `t3/`; a trailing slash is
optional, and an empty prefix adds nothing. Invalid characters in a static prefix
are replaced with hyphens. Custom instructions are appended to
the naming prompt and can specify issue IDs, namespaces, and casing.

These settings apply to automatically named new worktree branches. Select a project
to override its environment defaults. Worktree directories keep their original names.
If generation fails, or a custom name is invalid or already taken, the temporary
branch name remains.

## Scheduled tasks on mobile

Open **Settings → Scheduled tasks** to create scheduled tasks or manage existing
ones across your connected environments. Use the settings filter to narrow the
list by environment or project. Each task runs on the environment you choose,
using its project, model, and workspace settings. Fixed-time schedules use that
environment's time zone, which may differ from your phone's. Choose **Once**
to run a task a single time at a date and time in your own time zone. If the
environment is offline then, the task runs when it is back.

Under **Destination**, choose where runs go. **New thread each run** keeps every
run separate. The two one-thread choices start a thread on the first run and post
later runs there: one continues the same conversation, the other starts each run
in a fresh session that doesn't see earlier runs, so the thread stays readable
without the agent's context growing. To move a one-thread task, pick another
thread in its project under **Destination**. Moving such a task to another
project starts a new thread there on its next run.

Deleting a thread also deletes tasks that post into that thread. Tasks that start
a new thread on each run survive deletion of their previous threads.

You can edit, pause, resume, run immediately, or delete a task from the list.
Webhook tasks only run when their URL is called, so they can't be run
immediately.
Leaving an edited form asks before discarding unsaved changes.

## Webhook automations

In **Settings → Scheduled tasks**, choose **On webhook**
as a task's schedule to run it whenever another service calls its URL, such as
GitHub on a new pull request or a CI job that failed. A public URL needs a
[T3 Connect](remote-access.md) managed tunnel; after you save the task, copy
its URL from the editor. Without one, the editor shows only the URL's path.
**Rotate** replaces the URL and the old one stops working.

The prompt decides what the agent sees. Placeholders pull values out of the
request: `{{body.path}}` for a JSON or form field, `{{headers.name}}`,
`{{query.name}}`, `{{body}}` for the raw body, and `{{request}}` for everything.
For example, `Review this PR: {{body.pull_request.html_url}}` sends only the
pull request link. A placeholder with no value is left empty.

Each value reaches the agent wrapped in `<webhook-data-…>` tags and marked as
untrusted request data. This helps the agent tell it apart from your
instructions, but it doesn't guarantee the agent ignores what the text says.
Inside a value, every `$`, other currency sign and `@`, and a `/` that starts
a lone word, gets an invisible character after it, so mentions like `$skill`,
`@file` and `/command` don't act. Text copied from a value, such as an email
address or a command, carries that character too. Without a signature, anyone
with the URL can start a run with any content. A signature only proves which
service sent the request: a GitHub payload still carries text written by any
GitHub user.

For GitHub, turn on **Require signature**, keep the header
`x-hub-signature-256`, hex encoding and the `sha256=` prefix, and enter the
same secret in the repository's webhook settings with content type
`application/json`. Requests without a valid signature are rejected. Set this
up on desktop or web; mobile keeps an existing signature check but can't turn
one on.

To run only for some requests, add **Filters**. Each one tests a value named
like a placeholder, without the braces, such as `headers.x-github-event` equals
`pull_request` or `body.action` is one of `opened, reopened`. A task runs only
when every filter matches; other requests are answered normally, logged as
**Filtered** with the first filter that failed, and start nothing. Values
compare as text, and a value that is an object or a list only passes
**exists**. Separate **is one of** values with commas; a value can't contain
a comma or start or end with a space.

To suppress repeated deliveries, set a **Duplicate request key** template, such as
`{{headers.delivery-id}}`. The same key is ignored for seven days per task.
To combine a burst, set a **Coalesce key**, such as `{{body.id}}`, and a window
of 10–3600 seconds (120 by default). One run uses the latest body, headers,
and query when the window from the first delivery closes; later requests
do not extend it. Pending windows survive a server restart. Keys must contain
request placeholders; if any placeholder is missing, or the render is empty,
that key's rule is skipped. Clear the templates to turn dedupe off.

Duplicate and coalesced log entries share a limit of 10 per task per minute.
Additional deliveries are accepted without a log entry, and coalesced deliveries
always replace the persisted payload. Coalesced updates count toward a separate
60-per-minute validation limit; exceeding it receives HTTP 429.

On desktop and web, pick **Deliveries** from a task's menu to see recent
requests and the prompt each one produced.

If the environment is offline, the sender gets an error and nothing runs;
redeliver from the sender, such as GitHub's **Recent Deliveries**, once it is
back. To have T3 Connect keep requests instead, turn on **Hold webhooks while
offline** in **Settings → Sharing & access**. T3 Connect then stores requests to a
T3 Connect URL for up to 24 hours and delivers them when the environment
returns. Leave it off if you don't want request bodies stored outside your
machine. To skip requests that waited too long, set **Skip requests older
than** on the task.

## Defaults and inheritance

Threads contains the model and workspace for new threads. Browser controls agent browser
access. Source control & issues contains automatic pull, the default pull request merge method and text
generation. The same rows edit environment defaults or project overrides depending on the
project crumb.

The Projects category, under Code, holds the project's name, icon, actions,
checkouts and removal. Actions belong to a project: editing them creates the project's own list
on each selected environment, and reset returns to the environment's shared list. A project's
`t3.json` actions can be imported there. When a project has several checkouts on one environment,
choose one in the scope line at the top to see or change only that checkout's settings.

Settings a repository can also declare in `t3.json`, such as the workspace for new threads,
resolve in one order: a project override, then the environment setting, then `t3.json`, then the
built-in default. Leave a setting on **Inherit** to let the next tier decide. The worktree location
is the exception: `"worktreesDirectory"` in `t3.json` overrides the environment setting (see
[Worktree location](#worktree-location)).
Browser access changes apply when an agent session next starts.

New worktrees initialize git submodules recursively. If that step is slow because the repository
declares many nested submodules, set **Submodules** in **Settings → Worktrees** under Advanced (with the project
selected to override it there) to **Top level only** to stop at the ones the repository declares
itself, or **Skip** to leave them for a setup script. It resolves in the same order as the
workspace default: a `"worktreeSubmodules"` value in the `t3.json` of the branch being checked out
applies when the project and environment are both on **Inherit**.

New worktrees check out every file. For a large repository, set `"worktreeSparsePatternsPath"` in
`t3.json` to a repository-relative file of git sparse-checkout patterns in non-cone syntax. New
worktrees then check out only the matching files, before any other file is written. Both files are
read from the branch being checked out, so the patterns can leave out `t3.json` and `.gitmodules`.
If the pattern file is missing, creating the worktree fails instead of checking out everything.
Submodules still follow **Submodules** above, also under excluded paths; set it to **Skip** to leave
them empty. The first sparse worktree turns on Git's `extensions.worktreeConfig` for the repository.
This needs Git 2.35 or newer.

## Prepare a setup action

Select a project and one connected environment in **Settings → Projects → Actions**, then choose **Suggest setup**. On mobile, open the Actions section for the checkout you want to prepare. Inspection suggests an install command from package manager metadata and lockfile names. Conflicting or unsupported projects need a command you choose yourself.

Environment files start unselected. Selected files become symlinks to the original checkout when setup runs: editing either path changes the same file. Inspection does not read their contents. Existing real files in a worktree are preserved; conflicting symlinks fail setup. Windows requires permission to create symlinks; setup does not silently copy files instead.

An optional AI proposal uses an existing supported provider login or a configured text generator, with the model you select. Review the displayed context before requesting it; the request uses your provider allowance or API billing. Advice does not select environment files, save changes, or run commands. You can continue without AI.

Review the generated script, `t3.json` changes and Actions changes before saving. **Activate for this project** updates only the selected environment's project override. Saving repository files alone does not activate an action that is overridden by environment settings. Existing setup configuration requires manual integration when it cannot be safely preserved.

Commit both generated files into the branch used to create new worktrees before using the action. Saving and activation do not create a commit, and a new worktree cannot run an uncommitted script.

Saving does not install dependencies. The setup action runs through the normal worktree setup flow, and waits for completion before the agent starts. Install hooks execute as part of the command, so review it before creating a worktree. If files or Actions changed after the preview, inspect again. A partial save reports which files were saved and whether activation succeeded.

## Worktree location

New worktrees go in the `worktrees` folder of the T3 home directory. To put them somewhere else,
such as another drive, set **Settings → Worktrees → Worktree location** to an absolute path like
`D:\worktrees` or `~/worktrees`. The setting is per machine. Existing worktrees stay where they
are, and cleanup covers both the default folder and the custom one.

A repository can keep its worktrees inside itself instead: set `"worktreesDirectory": ".wt"` in
the `t3.json` of the main checkout. Unlike the settings above, this repository setting overrides the
environment's **Worktree location**: when the field is present, that project's new worktrees,
including delegated agents' worktrees, go directly inside the folder on every machine. When it is
absent, the environment's location applies. Only a folder inside the repository is accepted;
absolute paths, `~`, `..`, the repository root, symlinks and Git metadata are rejected. Creation
refuses a folder the repository does not ignore.

T3 Code cleans up, recovers and offers to delete only worktrees it created. Worktrees you made
yourself in the same folder are left alone, and worktrees T3 Code created stay cleanable after
you change or remove `worktreesDirectory`.

**Suggest setup** offers **Create worktrees in .wt inside this project** on desktop, web and mobile
for a project at the repository's main checkout. Review and save the proposed `t3.json` and
`.gitignore` changes together. The `.gitignore` entry is added unless the repository's own ignore
files already cover the folder, because your global excludes and `.git/info/exclude` do not reach
other clones. Commit both files.

## Fast worktree checkout on macOS

Fast worktree checkout is a beta. Turn it on for each Mac in **Settings → Labs → Fast worktree
checkout**. T3 Code then keeps a few recent checkouts of each repository in the `caches` folder of
the T3 home directory. A new worktree is cloned from one of them with APFS copy-on-write, which is
about twice as fast as writing every file and makes the first `git status` in it fast as well.
Turning it off deletes the cache.

The first worktree of a repository uses Git's normal checkout and fills the cache. It needs Git 2.42
or newer. Git's normal checkout is also used for worktrees on a different drive from the T3 home
directory, sparse checkouts, repositories whose attributes use filters such as Git LFS, and
repositories whose checkout settings changed.

If you set `core.fsmonitor=true` in a repository, T3 Code's automatic Git status uses Git's built-in
file monitor. Git then keeps one `git fsmonitor--daemon` process running per checkout it watches,
including T3-created worktrees.

## Storage cleanup

Open **Settings → Worktrees → Cleanup** to enable automatic cleanup on one machine or all connected
environments. Policies are off by default and run on the server at startup, when changed, and
hourly. Offline machines keep their existing policies.

Select a project to set **Automatic worktree cleanup** to **Inherit**, **Off**, or **Custom**.
Inherit follows each machine's rules; Off keeps that project's worktrees until you remove them
manually. Custom applies separate worktree rules to the selected project or checkout. Browser
captures and log retention remain machine-wide.

Worktrees can be removed after a chosen number of inactive days, after a thread settles, after
merging, or when they have no commits beyond the default branch and their thread is settled or
archived. Set settled retention to 0 days to remove a worktree at the next cleanup after
settlement. In repositories without remotes,
unchanged-worktree cleanup compares against the branch checked out in the project workspace;
if that checkout has a detached HEAD, the worktree is kept. Only worktrees T3 Code created are eligible.
Active sessions and shared worktrees prevent removal. **Keep worktrees with local changes** defaults
to **Uncommitted changes**, which protects tracked edits and untracked files but deletes ignored
files such as `.env` and build output. **Any local files** also protects ignored files other than
`node_modules`. **Edited tracked files** protects only tracked edits and allows untracked and
ignored files to be deleted. Removing a worktree T3 Code created removes everything inside it,
including other repositories you placed there; only a worktree of the same repository inside it
keeps it from being removed. Branches and thread history stay; starting another turn recreates the checkout.
Merge cleanup requires a merged pull request whose commits are included in the remote default
branch. A squash or rebase merge on GitHub also counts when the pull request targeted the default
branch and the worktree is still at the pull request's last commit.

Enable **Delete worktrees with deleted threads** to remove safe worktrees after their last
thread is deleted, including archived threads and worktrees left by earlier deletions. The
server waits for sessions and terminals to stop and retries skipped worktrees after restart.
Existing prompts for deleting a worktree manually remain available when this policy is off.

Choose **Delete now** to run the enabled rules immediately. The latest results show which
worktrees were removed or kept and why, plus any failures.
Results also list folders in the worktree folder that no thread uses, with their sizes; cleanup never removes them, so remove them manually if you want.

The inactive and settled retention periods also apply to the folders of
[threads without a project](./thread-sidebar.md#start-without-a-project). Those folders are not
Git repositories, so their files are deleted with them and cannot be recovered; the thread stays,
and its next turn starts in a new, empty folder. A folder is kept when it has a Git repository
anywhere inside it or when its thread has an enabled scheduled task. Every file in such a folder
counts as untracked, so only **Edited tracked files** removes a folder that holds anything other
than `node_modules`; the other two rules remove only empty folders. Folders that no thread uses
are listed here too.

Browser captures and rotated logs have separate retention periods. Expired capture links stop
working. Current logs, message attachments, and browser profiles are kept. New provider diagnostic
logs omit recognized image data and keep available details such as media type and approximate size.
Binary file or command output can still contain image fragments without a recognizable header.
Earlier log files remain on disk until rotation, retention expiry, or manual removal.

## Agent capabilities

In **Settings → Project → Agent capabilities**, choose a provider instance for each checkout.
**Refresh MCP and plugins** reads safe declarations and existing native observations without
starting a provider or connector. Configured or projected entries do not confirm runtime loading.
Native observations identify their session and time; offline or old evidence is marked stale.
Missing evidence and unsupported inventory are shown separately from a verified empty list.

## Local Library selections

On web and desktop, select a checkout in **Settings → Skills**, then open **Local Library**.
Select a skill to review the saved project selection, or open **Package tools** to import,
transfer, or work with complete packages. You can also open Skills from a project's
**Agent capabilities**. On mobile, select the project in **Settings → Projects → Agent
capabilities → Local Library**.
Each checkout shows its destination environment and project. Refresh the Library, inspect an absolute package
directory on that environment, then confirm its exact revision to import it. The directory must
contain a valid `t3-package.json`. Re-importing the same revision checks and repairs stored files.
Imported revisions are stored in that environment's Library, where every project on it can use
them. The selection belongs to the project; a checkout's `t3.json` pin replaces it in that checkout.

Select an imported package or individual components. The review shows selection changes, the
resulting dependency lock, conflicts, and blocked MCP components before you save. Use the removal
controls to take a component or package out of the draft, then save the reviewed selection. To
revert, remove the newer revision and select the older one. Imports retain older revisions and
never update a project's selection automatically. Codex, Claude, oMLX and OMP load native plugins
at session start. Restart the provider session to refresh native plugins.

Upgrade all environments and clients before committing `library.activePrompts` or publishing
packages with `instructions`. Older versions can reject these declarations or packages.

With **Active prompts** enabled, selected `instructions` components apply across providers.
Use a standalone `instructions/NAME.md` file with no hooks and at most 24,000 characters.
Automatic instructions do not count toward the 16 user pins. Pins and instructions share a
48,000-character budget. The prompt lists names that did not fit.

To pin selected skills by name,
add `"library": { "activePrompts": ["review"] }` to the checkout's `t3.json`. This works alongside
`selection` or with the saved project selection. Thread pins take priority, followed by harness
pins, project defaults, the checkout list and environment defaults. An empty checkout list
suppresses environment defaults. Turn pins off in a thread to suppress standing instructions too.

Ask an agent to preview `library_sync_project` with the project and linked destination.
To import missing revisions, use `dryRun: false` with full access on both sides. Each transfer
includes the entire revision, even files outside the selected components. The destination keeps
its own selection. Use the same tracked selection and lock there to activate the same revisions.

Reading server directories requires `filesystem.read`. Import also requires `settings.write`;
changing project selections requires `settings.write`. Paths refer to the selected environment,
including when controlling it remotely from a phone. Directory import requires macOS or Linux
with `/proc` available.

### Import from GitHub

Under **Import from GitHub**, paste a public `https://github.com/OWNER/REPO/tree/REF/FOLDER` URL
and inspect it. The environment resolves the branch, tag or commit to an exact commit, downloads
only that folder, and shows the revision, every file with its executable flag, the components, and
which components Codex, Claude and OMP could use. Confirm to import exactly that revision; if the
branch moved in the meantime, the import fails and you inspect again. Nothing in the source runs,
and no Git credentials or settings are used. Private repositories, symlinks, submodule contents
and files that look like credentials are not imported.

Folders without `t3-package.json` get a generated manifest when they hold `skills/NAME/SKILL.md`
folders, a single skill, or a folder of skills. Each skill depends on the package's shared files
and the sibling skills it links to. Agents, hooks, automations and native configuration are kept
as files and listed as unsupported. Turn on **Author's Claude Code distribution** only for a
folder the author built for Claude Code (it has `.claude-plugin/plugin.json`); it is imported as a
separate `-claude` package. Imports are limited to 2047 files and about 7.5 MB so they stay
transferable, and require `settings.write`. For a branch whose name matches another branch or tag
prefix, or has more than three slashes, use a commit URL.

### Author portable MCP packages

Under **Author portable MCP package**, you can save a portable remote HTTP (`https://`) or broker
stdio MCP server definition directly into that environment's Library. Header fields take portable
secret slot names rather than credential values, and authoring requires `settings.write`.

Authored broker MCP packages are stored as data only in this release and can be inspected,
transferred between environments, or published to a Connect registry. Broker MCP activation is off
in this release: selecting a broker MCP package (or a skill that depends on one) is blocked in
selection previews, project saves, checkout locks, and session launches. Existing legacy stdio MCP
packages continue to work as before.

### Pin a checkout's Library in t3.json

A repository can pin its own selection so every checkout of a branch, including new worktrees,
gets the same revisions. Add the exact revisions to the checkout's `t3.json` as shown below.

```json
{
  "library": {
    "selection": [
      { "packageId": "acme.review-kit", "revisionId": "sha256:…", "componentIds": ["review"] }
    ]
  }
}
```

On web and desktop, open **Package tools** under **Settings → Skills → Local Library**, then choose
**Inspect registered checkout**. A thread worktree shows its own lock read-only. In the mobile
project's capabilities, open **Checkout Library pin** and choose **Inspect checkout pin**. If the
checkout needs a lock, choose **Generate lock**. T3 Code writes `t3.library.lock.json` beside
`t3.json` and leaves `t3.json` untouched. Commit both files. Import the revisions into each
environment's Library before starting sessions there.

A declaration with a current lock replaces the saved project selection in that checkout. If the
lock is missing, stale, unreadable or names a revision this environment lacks, sessions in that
checkout fail to start instead of using the saved selection. After editing the declaration, choose
**Regenerate lock** when offered. T3 Code locks the declaration you inspected. If the lock or the
declaration changes before you write the lock, review the current state and retry.
Remove the `library` key to use the saved project selection again. Generating a lock requires
`filesystem.write` and `settings.write`.

## Connect registry

On web and desktop, open **Settings → Skills → Connect** to browse the skills published
to your Personal space and the teams you select. Search covers the results already loaded
from the listed sources. Use **Load more** for additional pages, and **Back to first results**
to return to the start. Open **Package tools** for package history, registry projects and
placements. On mobile, open **Settings → Connections → Library**. The local Library works
independently of Connect.

**Private Library** belongs to your account and is selected when you sign in. If you belong to
one or more teams on your Connect relay, choose a team in the Library space picker to browse its
shared revisions and projects; each revision shows who published it (or **unknown** when the relay
has no publisher record). Members can read and publish in a team Library. Team administrators can
also manage projects and placements and remove published revisions. If you lose access to a team
while viewing or writing to it, T3 Code clears that view and returns to Private Library without
repeating the action.

To publish, inspect an imported revision under **Local Library** and open the review for its
destination space. Select a team in **Connect** before using it as a destination. A revision
must stay within 8 MiB and 2,048 files. To pull a skill's package on web or desktop, choose its
Personal or team source and open the review for the destination environment. Check the revision
and file list before confirming. In **Package tools**, you can also pull an earlier revision.
The import adds the revision for future selection in that environment.

Under **Local Library**, **Connect registry project** lets you pick the Library space and
register a checkout as a new logical project or link it to an existing one there. Team project
selections and placement reports can reference revisions published in that team's Library. Reload
the registry project before retrying an edit if it changed elsewhere. **Report saved selection**
records the checkout's saved environment selection and the time it was reported. Manage the
selection used to start sessions through Local Library or the checkout's repository pin. Removing
or unlinking a record requires confirmation. Switching Library spaces or Connect accounts clears
open reviews and drafts.

## Project icons

Select the project and open Project to choose an icon, emoji, monogram, or image. The choice applies to
every checkout in the project group and appears on connected clients. Choose **Automatic** to let
T3 Code detect an icon again.

Choose **Monogram** in the icon picker to set one or two letters or numbers and a color.

When no image is found, web and desktop show a two-character monogram with a color
from the icon palette, derived from the saved project name. For example, `Nebula` becomes `NA`,
`Silver Orchard` becomes `SO`, and `M7 Forge` becomes `M7`.

## Keep the default branch current

In Source control & issues, enable **Automatically pull** to keep the default-branch checkout up to date
with its configured upstream. Choose an environment to set the default or a project to override it.
On mobile, use **Settings → Source control & issues** to change selected environment defaults or project overrides.

T3 Code only pulls when it can fast-forward and the checkout has no changed files, untracked files,
or local commits. It skips checkouts on another branch or without an upstream. If a checkout has
local work, resolve it yourself before automatic pulls can resume.
