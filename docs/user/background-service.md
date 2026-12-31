# Running T3 Code in the background

On Linux, macOS, and Windows, T3 Code can run as a service for your user so you
do not need to keep a terminal open.

## Manage the service

Install the `t3` CLI first ([Install T3 Code](./install.md#command-line)), then
run these commands on the machine that will host T3 Code:

| Task                                  | Command                |
| ------------------------------------- | ---------------------- |
| Set up access from your other devices | `t3 up`                |
| See how your other devices reach it   | `t3 status`            |
| Install and start                     | `t3 service install`   |
| Inspect status and log location       | `t3 service status`    |
| Move to a newer release               | `t3 update`            |
| Restart                               | `t3 service restart`   |
| Stop and remove from startup          | `t3 service uninstall` |

Uninstalling the service leaves your projects, threads, and settings intact.
Running `t3 service install` again repairs a service that `t3 service status`
reports as broken.

`t3 update` downloads the newest release on your channel and switches `t3`
and the service to it. Restarting interrupts running agent turns, terminals,
and remote clients, so it asks first; answer no and the service keeps running
the old version until you run `t3 service restart`. Pass `--yes` from a
script. A server you started by hand is left running; stop and start it again
to pick up the new version. Wait for any remote update already in progress
before updating; to match a remote client's version, follow
[Updating T3 Code](./updating.md).

Pass an exact version (`t3 update 0.0.42`) to pin one, `--channel nightly` to
switch trains, or `--allow-downgrade` to move backwards. `preview` is a
maintainers' test train: its builds can be broken and are never offered as
updates, so the installer and `t3 update` ask for confirmation before
installing one.

`t3 uninstall` removes the background service, the `t3` launcher, and the
downloaded versions after showing you the list and asking once. Your projects,
threads, and settings under `~/.t3/userdata` are kept, along with `service.env`
under T3 home. Pass `--yes` from a script.

## Move from T3 Code to kl42 Code

kl42 Code installs the `kl42code` command and keeps its data in `~/.kl42code`. A machine
that already has T3 Code data in `~/.t3` keeps using it, and its existing background
service, until you copy it:

1. Run `kl42code migrate-from-t3`. It changes nothing and shows what would be copied
   and what blocks it.
2. Finish running agent work, then stop the old service or desktop app yourself. The
   report prints the command.
3. Run `kl42code migrate-from-t3 --apply`, then follow the steps it prints: remove the
   old service, install the new one, and check `kl42code status`.

`~/.t3` is only read. Keep it: threads still use the worktrees inside it, and it is
the way back to T3 Code. Work done in kl42 Code is not copied back, and the two must not
run at the same time because they share one environment identity.

Commands in these guides written as `t3 …` work the same as `kl42code …`. Scripts that call
`t3` keep working if you point that name at the new command, for example
`ln -sf "$(command -v kl42code)" ~/.local/bin/t3`. Do this after you no longer need the old
T3 Code CLI under that name.

### Use the macOS app beside the background service

The app and the service cannot both run a server on the same home. On macOS, give the app
its own profile and let it connect to the service instead:

1. Quit kl42 Code.
2. Create the profile with **Local environment** off. This keeps settings that already exist and
   shows the result:

   ```sh
   profile="$HOME/Library/Application Support/kl42 Code Desktop/userdata"
   mkdir -p "$profile"
   file="$profile/desktop-settings.json"
   [ -e "$file" ] || [ -L "$file" ] || echo '{"localEnvironmentEnabled":false}' > "$file"
   cat "$file"
   ```

   The output must contain `"localEnvironmentEnabled": false`. If the profile had other settings,
   add that entry, or turn **Local environment** off in the app after step 3. If `cat` cannot find
   the file, it is a broken link: restore its target or remove the link, then run this again.

3. Open kl42 Code from Finder or the Dock.
4. Run `kl42code pair --base-dir ~/.kl42code` in a terminal, or pass `~/.t3` if the service
   still uses it. Paste the link into **Add environment** in the app. You pair once.

From then on the packaged app uses this profile whenever that settings file exists, even
while the service is stopped or after you remove it. An explicit `KL42CODE_HOME` or
`T3CODE_HOME` still wins. Projects and threads are not copied between the two homes.

If the settings file is empty, damaged or unreadable when the app starts, the app keeps **Local environment** off,
leaves the file alone and tells you which file to repair. If it cannot check the profile at
all, for example because its folder is not accessible or writable, or links to a disconnected
disk, it shows the path and stops instead of opening your ordinary home.

To go back to the ordinary home, quit kl42 Code, rename `desktop-settings.json` in the profile,
and open the app again. Rename it back to return to the profile. Stop the service first, or
the app cannot open a home the service is using with **Local environment** on.

The `kl42code` command uses one of two homes, depending on where it came from:

- The standalone command keeps the ordinary home, normally `~/.kl42code`, or `~/.t3` until you
  migrate.
- A command installed by the desktop app uses the home the app had when it installed it, which
  can be the separate profile. `ls -l "$(command -v kl42code)"` shows that home. Pass the
  service's home when you manage the service, for example
  `kl42code service status --base-dir ~/.kl42code`.

With separate homes, the app does not treat the service as this computer. `kl42code app` from
the standalone command does not find the app, and neither `kl42code app` nor a folder dropped
on the sidebar opens a project on the service. Use **Add project** in the app and choose the
service's environment. If you need those shortcuts, use one shared home instead: turn
**Local environment** off in the app before you install the service, and do not create the
separate profile.

## Back up and restore an environment

Create and check an encrypted backup from a terminal. T3 Code can keep running
while you create the backup.

```sh
t3 backup create environment.t3backup
t3 backup verify environment.t3backup
```

Both commands prompt for the passphrase without echoing it. For scripts, pass
`--passphrase-file <path>` and keep that file private. You need the passphrase to
restore the archive. Pass `--no-attachments` at creation to omit uploads.

Stop the background service or quit the desktop app before restoring to a home
it uses. Pass `--base-dir <path>` to specify the destination T3 home.

```sh
t3 backup restore environment.t3backup --base-dir <path>
```

On macOS and Linux, restore into an empty home or pass `--replace` for a
settled sealed home (upgrade a populated legacy home first, or choose an empty
home). Create and verify a separate backup first if you need a complete copy of
the previous environment; `--replace` moves the previous managed state to a
private rollback folder and prints its path. If a restore is interrupted on
macOS or Linux, keep T3 Code stopped and run
`t3 backup recover --base-dir <path>` (no archive or passphrase needed). Use
`--new-identity` if the original environment will stay in use. Pair clients
again, set up T3 Connect and Team Host access for the clone, and reconnect
any peer environments. Use the clone's new webhook URLs for scheduled tasks.
When recovering with the original identity, keep the original environment offline.

Backups carry threads, settings, saved provider credentials in the T3 home,
and Library data. Sign-ins in separate provider homes stay where they are.
Sign in again if the destination uses a different provider home. Copy project
folders and their Git history separately. Keep backups somewhere you can
reach if the source disk fails.

For backup size limits and a scratch restore drill, see the
[backup and restore runbook](../operations/backup-restore.md#one-t3-environment).

## Local network access

A new service answers only on this machine. Other devices reach it through
T3 Connect, or directly once you choose the local network in `t3 up` (or run
`t3 up --lan`, which sets `T3CODE_LAN=true` in `service.env`). It then listens on
your local network and Tailscale addresses, so the desktop and mobile apps on
the same network connect directly instead of through T3 Connect. It still does
not answer on public addresses. Anyone on the same network can reach the port,
so a pairing code is all that keeps them out. The hosted web app at app.t3.codes
stays on T3 Connect, because browsers block plain HTTP from an HTTPS page.

A service installed before `T3CODE_LAN` existed keeps listening on the local
network. `t3 status` says so, and `t3 up --no-lan` turns it off. Any
`T3CODE_HOST` value replaces this setting.

## Configure the service environment

Put custom environment variables in `service.env` under the service's T3 home
directory, normally `~/.t3/service.env`. This file survives service installation
and updates. For example:

```dotenv
T3CODE_PORT=3773
T3CODE_HOST=127.0.0.1
```

Use `KEY=VALUE` entries, quoting values that contain spaces or `#`. Values are
literal: shell commands and variable expansion are not evaluated. Entries
override the inherited service environment, except for `PATH`, `T3CODE_HOME`,
`T3_BOOT_SERVICE_UNIT`, and `T3_SERVICE_LAUNCHER_CONTEXT` (including case variants).

Run `t3 service restart` after changing the file. Changes apply when the service
starts again; switching the server version alone keeps the current values.
For a service installed before env-file support, run `t3 service install` once
with an up-to-date CLI.
`KL42CODE_HOST`, `KL42CODE_PORT`, and `KL42CODE_LAN` work like their `T3CODE_*` names and win
when both are set.
A missing file is ignored; other read failures stop service startup.
If the file contains credentials, restrict access to that file with `chmod 600`
(for the default T3 home, `chmod 600 ~/.t3/service.env`).

## Platform support

Linux needs systemd user services. Setup enables lingering so T3 Code starts at
boot and keeps running after logout. If this needs administrator permission,
setup prints a recovery command before changing the service.

macOS starts the service when you log in and stops it when you log out. Keep the
Mac logged in and awake for unattended remote access. Installing over SSH while
nobody is logged in at the Mac's screen can fail at the final start step; the
service is still installed and will start at the next login.

Windows starts the service when you log in and stops it when you sign out. It
runs without a window as the `t3code-<domain>-<user name>` task in Task Scheduler, and Task
Scheduler starts it again within a minute if it exits. Lock the screen instead
of signing out, and keep the PC awake, for unattended remote access. Installing
over SSH while nobody is signed in at the PC can fail at the final start step;
the service is still installed and will start at the next sign-in.

`t3 up` installs the service when you set up T3 Connect, but the two are managed
separately. Signing out of T3 Connect does not stop or uninstall the service.

## Keep the server responsive when agents use all memory

On Linux, agents already run with lower priority than the server. When they
fill the machine's memory, though, the kernel may still slow down or stop the
server, because only an administrator can reserve memory for it. Run, as your
normal user:

```sh
t3 service protect
```

It shows the system settings it will change, asks before applying them, and
then asks for your sudo password. If the machine runs Tailscale or SSH, it
also offers to protect them, so you can still reach the machine. Memory
protection takes effect at once. The server's protection from the kernel's
out-of-memory killer takes effect after `t3 service restart`. `t3 service status` reports whether
the protection is in place, and `t3 service protect --undo` removes it.

## Troubleshooting

Start with `t3 service status` on the host. It prints the log path and, on Linux,
checks whether the installed service is running, enabled, and allowed to survive
logout.

While a service update is pending, the launcher reserves the database. Starting
another server, restoring a backup, or repairing the database for that same
state directory has to wait. `t3 uninstall` refuses while the update is pending
to preserve its recovery files. `t3 service status` shows the update, any reason
it parked, and the next step. Pass the home named in the refusal if you reached
the database through a different path.

To give up a pending update, stop its launcher and run
`t3 service abandon-update --base-dir <path>`. For a managed service, stop it
from the service manager. For a launcher you started in a terminal, press
Ctrl+C. Abandoning keeps the snapshot for recovery. With a proved snapshot, it
restores that snapshot and selects the previous runtime. If a snapshot lacks
image metadata and the restore has yet to start, abandoning keeps the live
database when the previous runtime can read it.
If it can read only the snapshot, check that the snapshot belongs to this
database, then run `t3 service abandon-update --base-dir <path> --accept-unproved-snapshot`
to replace the live database. A snapshot from a different database image, a
missing snapshot, or an irregular snapshot cannot be accepted with this flag.

After an interrupted restore, restart the service to finish restoring a proved
snapshot. If status shows `--accept-unproved-snapshot`, stop the launcher,
verify that the snapshot belongs to this database, and run the command shown
in status to finish the restore.

If it stops when your SSH session closes, check for `linger-disabled`. An
administrator can enable lingering with:

```sh
sudo loginctl enable-linger "$(id -un)"
```

Over SSH, allow sudo to prompt:

```sh
ssh -t your-server 'sudo loginctl enable-linger "$(id -un)"'
```

Then retry service setup as your normal user. Run only the `loginctl` command
with sudo; running T3 Code as root creates a separate installation and Connect
identity. Without administrator access, run `t3 serve` in a terminal and keep
that session open.

| Status problem                          | Next step                                                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `linger-unavailable`                    | Run `loginctl show-user "$(id -un)" --property=Linger` and check that systemd-logind is available.                             |
| `user-manager-unavailable`              | Run `systemctl --user status` in a login session for the service user; check your distribution's systemd user-session support. |
| `service-disabled` or `service-stopped` | Read the log and, on Linux, `systemctl --user status t3code.service`, then use the repair command printed by T3 Code.          |
| `restart-pending`                       | A newer version is installed but the service still runs the previous one. Run `t3 service restart`.                            |

On macOS, check **System Settings → General → Login Items** if the service no
longer starts at login. If agent work cannot access Desktop, Documents, or
Downloads, or cannot reach devices on your local network, allow it under
**System Settings → Privacy & Security** (Files and Folders or Full Disk Access,
and Local Network) for the `t3` executable listed in `ProgramArguments` in
`~/Library/LaunchAgents/com.t3tools.t3code.service.plist`. The service runs
from a fixed path, `<T3 home>/runtime/launcher/t3`, so signed releases keep
these permissions across updates.

For failures after signing in to T3 Connect, see
[connection troubleshooting](./t3-connect-troubleshooting.md).

## Reclaim database space

T3 Code removes internal history older than a day on its own while it runs;
your conversations are kept. Databases created before this shrank automatically
still hold the freed space on disk until a one-time offline repair returns it
and turns on automatic shrinking. Settings > Maintenance (web and desktop) or
Settings > Maintenance (mobile) suggests the repair when at least 1 GiB can be
reclaimed.

When the desktop app or the background service runs T3 Code on that machine,
select **Reclaim** in Settings on web or desktop. T3 Code checks for free disk
space, then stops, repairs the database, and starts again. It is offline while
the repair runs, and running agents stop. If the repair fails, Settings shows
why.

In other cases, such as a server you started by hand, run `t3 doctor` on the
machine that hosts the environment. It reports the database size and the
space it can reclaim, then asks which repairs to run;
pass `--fix` to run the recommended ones without a prompt (for scripts), or
`--dry-run` to only report. An installed background service for the same data
directory is stopped for the repair and started again afterwards, also when
the repair fails. Quit a server you started by hand, or the desktop app, first:
the repair refuses to touch a database that is in use, and names the server
process that holds it when it can tell. While the repair runs, a server started
for the same data directory, for example by a desktop app connecting over SSH,
is refused until the repair ends. Use `--base-dir` for a different data
directory.

The repair's time grows with the size of the whole database, not only the
space it reclaims, and can exceed an hour on a large database or a slow disk;
`t3 doctor` shows each step as it runs. It rebuilds the database through a
temporary copy, so it needs free space of about twice the data still in use
(the database size minus the reclaimable space): once in the system temporary
directory (on Linux and macOS, `TMPDIR`, or `/var/tmp` when it is not set) and
once next to the database for its write-ahead log.

If you upgraded from a version before 0.1.0, its database (`state.sqlite`) is
still kept next to the current one so you can roll back. `t3 doctor` offers to
delete it, but never selects that repair for you and `--fix` skips it: once it
is gone, a version before 0.1.0 starts with no threads or settings. It does
not offer to delete it while any project or thread you have not deleted is
missing from the current database, so the old file stays available for
recovery.
