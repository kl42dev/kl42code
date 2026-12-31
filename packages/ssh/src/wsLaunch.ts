// WS additions to the remote SSH launch and runner scripts in tunnel.ts. tunnel.ts keeps
// only placeholders and calls; the shell functions here override or extend its own.
import {
  BOOT_SERVICE,
  CLI_NAME,
  DEFAULT_HOME_DIRNAME,
  HOME_DATABASE_PATHS,
  HOME_IN_USE_PATHS,
  LEGACY_BOOT_SERVICE,
  LEGACY_HOME_DIRNAME,
} from "@t3tools/shared/brand";
import {
  isPrivateReleaseVersion,
  KL42CODE_RELEASES_REPOSITORY_MISSING_MESSAGE,
  privateReleasesRepository,
} from "@t3tools/shared/cliRelease";

/** How long a launch waits for an installed background service it started. */
export const WS_SERVICE_START_WAIT_MS = 20_000;

// Prints `<pid> <port> <host>`; rejects a runtime record whose PID now names another process.
const WS_RUNTIME_INFO_SCRIPT = String.raw`const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
const runtimePath = process.argv[2] ?? "";
try {
  const runtime = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
  const pid = Number(runtime.pid);
  const port = Number(runtime.port);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
    process.exit(1);
  }
  const origin = new URL(String(runtime.origin ?? ""));
  if (origin.protocol !== "http:") process.exit(1);
  let host = origin.hostname.replace(/^\[|\]$/g, "");
  if (["0.0.0.0", "::"].includes(host)) host = "127.0.0.1";
  if (!/^[a-zA-Z0-9._:-]+$/.test(host)) process.exit(1);
  process.kill(pid, 0);
  const recordedAt = Date.parse(String(runtime.startedAt ?? ""));
  if (Number.isFinite(recordedAt)) {
    const ps = (args) => cp.execFileSync("ps", args, {
      encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: 2000,
    });
    let startedAt = NaN;
    try {
      startedAt = Date.parse(ps(["-p", String(pid), "-o", "lstart="]).trim() + " UTC");
    } catch {
      // Unknown identity stays conservative, matching legacyOwnerIsLive.
    }
    if (Number.isFinite(startedAt) && startedAt > recordedAt + 1000) {
      let command = "";
      try {
        command = ps(["-ww", "-p", String(pid), "-o", "command="]).trim();
      } catch {
        // A clock step can change lstart; unknown command metadata cannot disprove ownership.
      }
      const baseDir = path.dirname(path.dirname(runtimePath));
      const homeFlag = ["--base-dir", "--home-dir"].some((flag) =>
        (" " + command + " ").includes(" " + flag + " " + baseDir + " ") ||
        (" " + command + " ").includes(" " + flag + "=" + baseDir + " "));
      const hasHomeFlag = /(?:^|\s)--(?:base|home)-dir(?:=|\s)/.test(command);
      const homeRuntime = command.startsWith(baseDir + "/runtime/") || command.includes(" " + baseDir + "/runtime/");
      const serverCommand = /(?:^|\s)(?:serve|__service\S*)(?:\s|$)/.test(command);
      if (command && (!serverCommand || !(hasHomeFlag ? homeFlag : homeRuntime))) process.exit(1);
    }
  }
  process.stdout.write(pid + " " + port + " " + host);
} catch {
  process.exit(1);
}`;

const WS_WAIT_READY_SCRIPT = String.raw`const http = require("node:http");
const port = Number.parseInt(process.argv[2] ?? "", 10);
const timeoutMs = Number.parseInt(process.argv[3] ?? "", 10);
const probeTimeoutMs = Number.parseInt(process.argv[4] ?? "", 10);
const host = process.argv[5] || "127.0.0.1";
if (!Number.isInteger(port) || !Number.isInteger(timeoutMs) || !Number.isInteger(probeTimeoutMs)) {
  process.exit(1);
}
const deadline = Date.now() + timeoutMs;
const probe = () => new Promise((resolve) => {
  const request = http.get({ hostname: host, port, path: "/", timeout: probeTimeoutMs }, (response) => {
    response.resume();
    response.once("end", () => resolve(response.statusCode >= 200 && response.statusCode < 300 ? "ready" : "not-ready"));
    response.once("close", () => resolve("not-ready"));
  });
  request.once("timeout", () => {
    request.destroy();
    resolve("not-ready");
  });
  request.once("error", (error) => resolve(error?.code === "ECONNREFUSED" ? "refused" : "not-ready"));
});
(async () => {
  let refusedOnly = true;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result === "ready") process.exit(0);
    refusedOnly &&= result === "refused";
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  process.exit(refusedOnly ? 2 : 1);
})().catch(() => process.exit(1));`;

const WS_SERVICE_INSTALLED_SCRIPT = String.raw`const fs = require("node:fs");
const path = require("node:path");
try {
  const contents = fs.readFileSync(process.argv[2], "utf8");
  const systemd = /^Environment=T3CODE_HOME=(.*)$/m.exec(contents)?.[1]?.trim();
  const plist = /<key>T3CODE_HOME<\/key>\s*<string>([^<]*)<\/string>/.exec(contents)?.[1];
  const baseDir = systemd === undefined
    ? plist?.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")
    : (systemd.startsWith('"') && systemd.endsWith('"')
        ? systemd.slice(1, -1).replaceAll('\\"', '"').replaceAll("\\\\", "\\")
        : systemd).replaceAll("%%", "%");
  const canonical = (dir) => fs.existsSync(dir) ? fs.realpathSync(dir) : path.resolve(dir);
  // Unknown configuration stays conservative: an installed service may own this home.
  process.stdout.write(baseDir === undefined || canonical(baseDir) === canonical(process.argv[3]) ? "true" : "false");
} catch {
  process.stdout.write("true");
}`;

/**
 * Defined after tunnel.ts's own launch functions, so `resolve_default_runtime_port` and
 * `wait_ready` here replace them: a reused server may listen on a non-loopback host, and a
 * recycled runtime-record PID is not its owner. The last record read caches its host, so
 * every probe does not reread it.
 */
export function buildWsLaunchFunctions(input: { readonly probeTimeoutMs: number }): string {
  const probeTimeoutMs = String(input.probeTimeoutMs);
  const serviceWaitSeconds = String(WS_SERVICE_START_WAIT_MS / 1000);
  const serviceWaitTicks = String(WS_SERVICE_START_WAIT_MS / 100);
  return `WS_HOST_FILE="$STATE_DIR/ws-runtime-host"
rm -f "$WS_HOST_FILE"
ws_record_key() {
  printf '%s:%s' "$(cat "$1/pid" 2>/dev/null || true)" "$(cat "$1/port" 2>/dev/null || true)"
}
# Names the server beside its home: an older client rewrites the pid and port but not this file.
ws_record_home() {
  printf '%s:%s\\n' "$(ws_record_key "$STATE_DIR")" "$DEFAULT_SERVER_HOME" >"$STATE_DIR/home"
}
# Clients that wrote no matching home only ever served the legacy one.
ws_record_serves_home() {
  WS_RECORD="$(cat "$1/home" 2>/dev/null || true)"
  WS_RECORD_KEY="$(ws_record_key "$1")"
  case "$WS_RECORD" in
    "$WS_RECORD_KEY:"*) WS_RECORD="\${WS_RECORD#"$WS_RECORD_KEY:"}" ;;
    *) WS_RECORD="$HOME/${LEGACY_HOME_DIRNAME}" ;;
  esac
  [ "$WS_RECORD" = "$DEFAULT_SERVER_HOME" ]
}
# The recorded server may hold running agents of the other home, so it is left alone.
if { [ -f "$PID_FILE" ] || [ -f "$PORT_FILE" ]; } && ! ws_record_serves_home "$STATE_DIR"; then
  printf 'The recorded remote T3 server uses %s, not %s, so it was not reused. If it still runs, it was left running.\\n' "$WS_RECORD" "$DEFAULT_SERVER_HOME" >&2
  rm -f "$PID_FILE" "$PORT_FILE" "$MANAGED_FILE" "$STATE_DIR/home"
fi
ws_runtime_info() {
  if [ "$T3_ARCHIVE_MODE" = "1" ]; then
    "$RUNNER_FILE" __ssh-helper ws-runtime-info "$DEFAULT_RUNTIME_FILE"
    return
  fi
  node - "$DEFAULT_RUNTIME_FILE" <<'NODE'
${WS_RUNTIME_INFO_SCRIPT}
NODE
}
resolve_default_runtime_port() {
  WS_RUNTIME_INFO="$(ws_runtime_info)" || return 1
  set -- $WS_RUNTIME_INFO
  [ -n "\${2:-}" ] || return 1
  printf '%s %s\\n' "$2" "\${3:-127.0.0.1}" >"$WS_HOST_FILE"
  printf '%s %s' "$1" "$2"
}
ws_remote_host() {
  set -- $(cat "$WS_HOST_FILE" 2>/dev/null || true)
  if [ "\${1:-}" = "$REMOTE_PORT" ] && [ -n "\${2:-}" ]; then
    printf '%s' "$2"
  else
    printf '127.0.0.1'
  fi
}
# Loopback stays implicit, so the launch output is unchanged for a loopback server.
ws_remote_host_field() {
  WS_REMOTE_HOST="$(ws_remote_host)"
  [ "$WS_REMOTE_HOST" = "127.0.0.1" ] || printf '"remoteHost":"%s",' "$WS_REMOTE_HOST"
}
wait_ready() {
  WS_REMOTE_HOST="$(ws_remote_host)"
  if [ "$T3_ARCHIVE_MODE" = "1" ]; then
    "$RUNNER_FILE" __ssh-helper ws-wait-ready "$REMOTE_PORT" "$1" "${probeTimeoutMs}" "$WS_REMOTE_HOST"
    return
  fi
  node - "$REMOTE_PORT" "$1" "${probeTimeoutMs}" "$WS_REMOTE_HOST" <<'NODE'
${WS_WAIT_READY_SCRIPT}
NODE
}
ws_service_matches_home() {
  if [ "$T3_ARCHIVE_MODE" = "1" ]; then
    "$RUNNER_FILE" __ssh-helper service-installed "$WS_SERVICE_FILE" "$DEFAULT_SERVER_HOME"
    return
  fi
  node - "$WS_SERVICE_FILE" "$DEFAULT_SERVER_HOME" <<'NODE'
${WS_SERVICE_INSTALLED_SCRIPT}
NODE
}
ws_find_service() {
  WS_SERVICE_FILE=""
  case "$(uname -s)" in
    Darwin) WS_SERVICE_FILE="$HOME/Library/LaunchAgents/$WS_SERVICE_LABEL.plist" ;;
    Linux)
      WS_SERVICE_FILE="$(systemctl --user show --property=FragmentPath --value "$WS_SERVICE_UNIT" 2>/dev/null || true)"
      if [ ! -f "$WS_SERVICE_FILE" ]; then
        case "\${XDG_CONFIG_HOME:-}" in
          /*) WS_SERVICE_FILE="$XDG_CONFIG_HOME/systemd/user/$WS_SERVICE_UNIT" ;;
          *) WS_SERVICE_FILE="$HOME/.config/systemd/user/$WS_SERVICE_UNIT" ;;
        esac
        [ -f "$WS_SERVICE_FILE" ] || WS_SERVICE_FILE="$HOME/.config/systemd/user/$WS_SERVICE_UNIT"
      fi
      ;;
  esac
  [ -f "$WS_SERVICE_FILE" ] && [ "$(ws_service_matches_home 2>/dev/null || true)" != "false" ]
}
# An installed background service owns this home, so start it instead of a second server.
# Once it holds the home, the owner wait that follows adopts it.
ws_start_installed_service() {
  [ -z "$REMOTE_PORT" ] || return 0
  WS_SERVICE_LABEL="${BOOT_SERVICE.launchdLabel}"
  WS_SERVICE_UNIT="${BOOT_SERVICE.systemdUnit}"
  if ! ws_find_service; then
    WS_SERVICE_LABEL="${LEGACY_BOOT_SERVICE.launchdLabel}"
    WS_SERVICE_UNIT="${LEGACY_BOOT_SERVICE.systemdUnit}"
    ws_find_service || return 0
  fi
  ! home_owned || return 0
  case "$(uname -s)" in
    Darwin)
      WS_SERVICE_DOMAIN="gui/$(id -u)"
      # A LaunchAgent belongs to an existing GUI session; SSH must not create one.
      if launchctl print "$WS_SERVICE_DOMAIN" >/dev/null 2>&1; then
        launchctl kickstart "$WS_SERVICE_DOMAIN/$WS_SERVICE_LABEL" >/dev/null 2>&1 ||
          launchctl bootstrap "$WS_SERVICE_DOMAIN" "$WS_SERVICE_FILE" >/dev/null 2>&1 || true
      fi
      ;;
    Linux) systemctl --user start --no-block "$WS_SERVICE_UNIT" >/dev/null 2>&1 || true ;;
  esac
  WS_SERVICE_WAITED=0
  WS_SERVICE_DEADLINE=$(($(date +%s) + ${serviceWaitSeconds}))
  while :; do
    if adopt_default_server; then return 0; fi
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
    ! home_owned || return 0
    [ "$WS_SERVICE_WAITED" -lt ${serviceWaitTicks} ] && [ "$(date +%s)" -lt "$WS_SERVICE_DEADLINE" ] || break
    sleep 0.1
    WS_SERVICE_WAITED=$((WS_SERVICE_WAITED + 1))
  done
  printf 'The remote T3 service is installed but not running for %s. If nobody is logged in on that machine, log in first. Otherwise, check \`${CLI_NAME} service status\` (or \`t3 service status\`) on that machine and repair or reinstall it with \`service install\`, then retry. On Linux, the systemd user manager must be available (lingering may be needed after reboot). No SSH server was started.\\n' "$DEFAULT_SERVER_HOME" >&2
  exit 1
}`;
}

/**
 * The home the remote CLI would use, by the rules of `resolveDefaultBaseDir` in
 * `@t3tools/shared/defaultHome`. Launch records stay under `~/.t3/ssh-launch`, which older clients
 * share.
 */
export const WS_DEFAULT_SERVER_HOME_SCRIPT = `ws_denied() {
  ws_cur=""
  ws_rest="\${1#/}"
  ws_hops=0
  while [ -n "$ws_rest" ]; do
    case "$ws_rest" in
      */*) ws_part="\${ws_rest%%/*}"; ws_rest="\${ws_rest#*/}" ;;
      *)   ws_part="$ws_rest"; ws_rest="" ;;
    esac
    if [ -z "$ws_part" ] || [ "$ws_part" = "." ]; then
      continue
    fi
    if [ "$ws_part" = ".." ]; then
      ws_cur="\${ws_cur%/*}"
      continue
    fi
    ws_next="$ws_cur/$ws_part"
    if [ -L "$ws_next" ]; then
      ws_hops=$((ws_hops + 1))
      if [ "$ws_hops" -gt 40 ]; then
        return 1
      fi
      ws_link=$(readlink "$ws_next" 2>/dev/null) || return 1
      case "$ws_link" in
        /*) ws_cur=""; ws_link="\${ws_link#/}" ;;
      esac
      if [ -n "$ws_rest" ]; then
        ws_rest="$ws_link/$ws_rest"
      else
        ws_rest="$ws_link"
      fi
      continue
    fi
    ws_cur="$ws_next"
    if [ -n "$ws_rest" ] && [ -d "$ws_cur" ] && [ ! -x "$ws_cur" ]; then
      return 0
    fi
  done
  return 1
}
ws_present() {
  [ -e "$1" ] || [ -L "$1" ] || ws_denied "$1"
}
ws_has_database() {
  if [ -f "$1" ]; then
    [ -s "$1" ] || { [ -f "$1-wal" ] && [ -s "$1-wal" ]; } || ws_denied "$1-wal"
  else
    ws_denied "$1"
  fi
}
DEFAULT_SERVER_HOME="$HOME/${DEFAULT_HOME_DIRNAME}"
if ! { ${HOME_DATABASE_PATHS.map((file) => `ws_has_database "$HOME/${DEFAULT_HOME_DIRNAME}/${file}"`).join(" || ")}; } &&
  { ${HOME_IN_USE_PATHS.map((file) => `ws_present "$HOME/${LEGACY_HOME_DIRNAME}/${file}"`).join(" || ")}; }; then
  DEFAULT_SERVER_HOME="$HOME/${LEGACY_HOME_DIRNAME}"
fi`;

/**
 * WS and kl42 Code runtimes are published only to private repositories. Overrides the runner's
 * `t3_fetch` to download through an authenticated GitHub CLI; there is no public fallback.
 */
export function buildWsReleaseFetch(
  archiveVersion: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (!isPrivateReleaseVersion(archiveVersion)) return "";
  const repository = privateReleasesRepository(archiveVersion, env);
  if (repository === undefined) {
    return `  t3_fetch() {
    printf '%s\\n' '${KL42CODE_RELEASES_REPOSITORY_MISSING_MESSAGE}' >&2
    exit 1
  }`;
  }
  return `  t3_fetch() {
    if ! command -v gh >/dev/null 2>&1; then
      printf 'Private runtime %s requires GitHub CLI authenticated for ${repository} on this host, or a coordinated runtime installation.\\n' "$T3_ARCHIVE_VERSION" >&2
      exit 1
    fi
    if ! gh release download "$T3_ARCHIVE_VERSION" --repo ${repository} --pattern "\${2##*/}" --dir "\${2%/*}"; then
      printf 'Could not download private runtime %s. Check gh authentication and access to ${repository} on this host.\\n' "$T3_ARCHIVE_VERSION" >&2
      exit 1
    fi
  }`;
}
