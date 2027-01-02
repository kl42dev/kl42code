# MCP servers

MCP servers give agents extra tools, such as an issue tracker or a browser. Add one to T3 Code and
every agent that supports MCP servers gets it, with one place to keep its credentials. Servers in an
agent's own config keep working, and T3 Code never edits that config. To connect another app to
T3 Code instead, see [Outside agents](./outside-agents.md).

## Add a server

Open **Settings → Tools**, pick the environment, and select **Add server**. Enter a command that runs
on the environment's machine, or the URL of a server. You can also ask an agent in a local thread to
add one; it asks you for any key in a private card.

New sessions get the change. If a running thread still has the old tools, run **Restart agent
session** from the command palette.

A command server starts when an agent first uses it. Turn on **Start with every session** for one that
has to run from the beginning, such as a file watcher.

## Credentials

Mark a header or environment variable **Secret** to keep its value out of the settings file. It is
never shown again; type a new value to replace it.

To read a value from the environment's own variables, write `${NAME}`, for example
`Bearer ${GITHUB_TOKEN}`. `${NAME:-default}` uses the default when the variable is missing. Without a
default, a missing variable leaves the server out, and Settings says which one. A T3 Code that runs in
the background does not read your shell profile, so set the variable in its
[service environment](./background-service.md#configure-the-service-environment).

A saved secret belongs to the address or command you saved it for. If you change either, enter the
secret again.

URLs must use `https`. T3 Code refuses plain `http` to any other machine, including private network
addresses, because headers and data would travel unencrypted. `http://localhost` works.

## One project or one thread

Select a project in **Settings → Tools** to turn the environment's servers on or off there, or to add
servers only that project uses. A project server with the same name as an environment server replaces
it in that project. **Reset** makes the project follow the environment again.

To switch a server for one thread, open the thread's **Agent** panel and use its **MCP servers**
switches. They wait until the current work is finished and apply from the next message.

## When servers are off

MCP servers are off while the environment is shared with a team, because everyone on the team would
act with your credentials. They come back when you stop sharing.

If your organization manages MCP servers, every thread follows its choice and the switches are locked.

If you cannot change servers, your connection does not have permission to change providers and
settings on that environment. If Settings asks you to update T3 Code, that environment runs an older
version.
