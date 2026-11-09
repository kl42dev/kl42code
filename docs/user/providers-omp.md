# OMP

T3 Code connects directly to the Oh My Pi (`omp`) native RPC interface. Install OMP 18.18.3 or newer on the machine running your T3 server, configure its model provider there, then enable **OMP** in Settings. If `omp` is not on that server's PATH, set its binary path.

OMP keeps its configured models, authentication, project context, extensions, and skills. The model picker uses OMP's discovered models and thinking levels. Workspace slash commands and skills appear in the composer. Terminal-only widgets and editors that require a custom terminal renderer are not displayed.

Assistant text, reasoning, tool output, compaction, usage, and native subagent progress appear in the conversation. You can stop or steer a running turn and queue subsequent messages. A yielded model response remains active while OMP reports pending asynchronous work. OMP confirmation, selection, text-input, editor, and structured question dialogs appear in T3 Code; pending dialogs do not survive a process restart.

Supervised mode asks before commands and changes. Auto-accept edits allows the built-in edit and write tools; Full access runs without T3 confirmations. These controls use OMP's blocking extension hook. Native subagent approval forwarding is not supported; use the OMP terminal for workflows requiring separate child approval dialogs.

Native OMP sessions can be discovered and imported. Close the conversation in the OMP terminal before continuing it in T3. T3 resumes the original session file and checks exclusive ownership; it refuses to continue if another process still owns it. Conversations previously continued through a private T3 copy keep using that copy.

Import captures the visible history. If the native history grows before the first T3 turn, import it again to add the new messages without duplicates. T3 refuses changed imports until they are refreshed. Rebranched history and external edits after a conversation has started in T3 are not automatically merged into T3's history. Do not alternate controllers expecting live synchronization. Native conversation forks and rollback use OMP's session tree. Project paths must exist on the server that owns the provider.

Provider settings show version advisories and an update action when the installation supports it. Native installations use `omp update`; package-managed installations use their owning manager. Updates run separately from existing agent processes and refresh provider metadata afterward. Existing processes retain the version they started with; start a new session to use the updated binary. T3 does not automatically update OMP, change its release channel, or update plugins.

T3's MCP tools are available to the agent. Open a native subagent's **Work** panel to inspect its transcript, send an instruction while it runs, or stop it without stopping the parent conversation. Refresh the panel to fetch new transcript entries; it retains a bounded recent history while the provider session is available. Native TODO lists appear in T3's task panel, including their saved state when a conversation resumes. Blocked and abandoned tasks keep that meaning in their labels.

Structured plan review and approvals for native subagents are not supported by standard OMP's headless interface. The Plan switch remains hidden. Use the OMP terminal for workflows that need those features. Child wait/fork controls, terminal UI themes, widgets, live voice, and terminal input shortcuts remain unavailable in T3.
