# OMP

T3 Code connects directly to the Oh My Pi (`omp`) native RPC interface. Install OMP 18.18.3 or newer on the machine running your T3 server, configure its model provider there, then enable **OMP** in Settings. If `omp` is not on that server's PATH, set its binary path.

Set **Config folder** on an OMP instance in **Settings > Providers** to give it a
separate directory for `models.yml`, sign-in, and sessions. The path is on the
selected server. Leave it blank to use the existing configuration. An OMP
instance using a named profile follows that profile's folder.

OMP keeps its configured models, authentication, project context, extensions, and skills. The model picker uses OMP's discovered models and thinking levels. Choose **Omp default** in the picker to let OMP decide: it then follows OMP's own model roles, `/model`, and fallbacks, and the conversation shows a notice when OMP falls back to another model. Picking a specific model pins only the main agent for that thread; subagents, commits, and other roles keep using OMP's role models. Workspace slash commands and skills appear in the composer. Terminal-only widgets and editors that require a custom terminal renderer are not displayed.

Assistant text, reasoning, tool output, compaction, usage, and native subagent progress appear in the conversation. You can stop or steer a running turn and queue subsequent messages. A yielded model response remains active while OMP reports pending asynchronous work. OMP confirmation, selection, text-input, editor, and structured question dialogs appear in T3 Code; pending dialogs do not survive a process restart.

Supervised mode asks before commands and changes. Auto-accept edits allows the built-in edit and write tools; Full access runs without T3 confirmations. These controls use OMP's blocking extension hook. Native subagent approval forwarding is not supported; use the OMP terminal for workflows requiring separate child approval dialogs.

Native OMP sessions can be discovered and imported. Close the conversation in the OMP terminal before continuing it in T3. T3 resumes the original session file and checks exclusive ownership; it refuses to continue if another process still owns it. Conversations previously continued through a private T3 copy keep using that copy.

Import captures the visible history. If the native history grows before the first T3 turn, import it again to add the new messages without duplicates. T3 refuses changed imports until they are refreshed. Rebranched history and external edits after a conversation has started in T3 are not automatically merged into T3's history. Do not alternate controllers expecting live synchronization. Native conversation forks and rollback use OMP's session tree. Project paths must exist on the server that owns the provider.

Provider settings show version advisories and an update action when the installation supports it. In upstream T3 Code, native installations use `omp update` and package-managed installations use their owning manager. On WS servers, the update action uses the private WS runtime channel. The server host needs Python 3.12 or newer and GitHub CLI authenticated for the private artifact repository. If the instance has open OMP sessions during first adoption, the update reports that you need to close them and retry. Updates are user-initiated and refresh provider metadata afterward. Existing processes retain the version they started with. Start a new session to use the updated binary. Manage plugin updates separately.

On WS servers, use **Update** on each managed OMP instance you want to move to 19. Each instance has its own binary path, including paths you configure manually. If OMP reports that another major is in use, finish and close that version's sessions, wait for its daemon to exit, then retry.

T3's MCP tools are available to the agent. Open a native subagent's **Work** panel to inspect its transcript, send an instruction while it runs, or stop it without stopping the parent conversation. Refresh the panel to fetch new transcript entries; it retains a bounded recent history while the provider session is available. Native TODO lists appear in T3's task panel, including their saved state when a conversation resumes. Blocked and abandoned tasks keep that meaning in their labels.

Standard OMP's headless interface does not support native plan review or subagent approvals, so the Plan switch remains hidden. Servers using an OMP build that advertises native RPC support can enable Plan mode, review the proposed plan, choose how to continue, and answer subagent approvals in T3. `/plan-review` reopens the current plan. Pending reviews can recover after a provider restart; a response to an older review is rejected. Select the intended OMP executable in provider settings on the server that runs the agent. Child wait/fork controls, terminal UI themes, widgets, live voice, and terminal input shortcuts remain unavailable in T3.

## Model roles and OMP settings

Open **Settings → Providers → OMP** and load **OMP models and settings** to change them without the OMP terminal. On mobile, open **Settings → Providers** and tap **Models and settings** under OMP. Model roles set which model OMP uses for the default agent, subtasks, commits, and other work. Pick **This machine** to save a role for every project, or pick a project to save it for that project only; the first project role turns on OMP's per-project role storage. The default role is the model **Omp default** threads start on. The settings list is OMP's own `/settings` panel, saved in OMP's configuration on the server, so it also applies to OMP in a terminal. Running conversations may need a new session to pick up a change. This needs an OMP build with settings RPC support; older builds report that it is unsupported.
