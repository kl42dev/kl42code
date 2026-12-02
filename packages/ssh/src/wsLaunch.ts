// WS additions to the remote SSH launch and runner scripts in tunnel.ts. tunnel.ts keeps
// only placeholders and calls; the shell functions here override or extend its own.
import { isWsReleaseVersion, WS_RELEASES_REPOSITORY } from "@t3tools/shared/cliRelease";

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
# An installed background service owns this home, so start it instead of a second server.
# Once it holds the home, the owner wait that follows adopts it.
ws_start_installed_service() {
  [ -z "$REMOTE_PORT" ] || return 0
  WS_SERVICE_FILE=""
  case "$(uname -s)" in
    Darwin) WS_SERVICE_FILE="$HOME/Library/LaunchAgents/com.t3tools.t3code.service.plist" ;;
    Linux)
      WS_SERVICE_FILE="$(systemctl --user show --property=FragmentPath --value t3code.service 2>/dev/null || true)"
      if [ ! -f "$WS_SERVICE_FILE" ]; then
        case "\${XDG_CONFIG_HOME:-}" in
          /*) WS_SERVICE_FILE="$XDG_CONFIG_HOME/systemd/user/t3code.service" ;;
          *) WS_SERVICE_FILE="$HOME/.config/systemd/user/t3code.service" ;;
        esac
        [ -f "$WS_SERVICE_FILE" ] || WS_SERVICE_FILE="$HOME/.config/systemd/user/t3code.service"
      fi
      ;;
  esac
  [ -f "$WS_SERVICE_FILE" ] && [ "$(ws_service_matches_home 2>/dev/null || true)" != "false" ] || return 0
  ! home_owned || return 0
  case "$(uname -s)" in
    Darwin)
      WS_SERVICE_DOMAIN="gui/$(id -u)"
      # A LaunchAgent belongs to an existing GUI session; SSH must not create one.
      if launchctl print "$WS_SERVICE_DOMAIN" >/dev/null 2>&1; then
        launchctl kickstart "$WS_SERVICE_DOMAIN/com.t3tools.t3code.service" >/dev/null 2>&1 ||
          launchctl bootstrap "$WS_SERVICE_DOMAIN" "$WS_SERVICE_FILE" >/dev/null 2>&1 || true
      fi
      ;;
    Linux) systemctl --user start --no-block t3code.service >/dev/null 2>&1 || true ;;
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
  printf 'The remote T3 service is installed but not running for %s. If nobody is logged in on that machine, log in first. Otherwise, check \`t3 service status\` on that machine and repair or reinstall it with \`t3 service install\`, then retry. On Linux, the systemd user manager must be available (lingering may be needed after reboot). No SSH server was started.\\n' "$DEFAULT_SERVER_HOME" >&2
  exit 1
}`;
}

/**
 * WS runtimes are published only to the private release repository. Overrides the runner's
 * `t3_fetch` to download through an authenticated GitHub CLI; there is no public fallback.
 */
export function buildWsReleaseFetch(archiveVersion: string): string {
  if (!isWsReleaseVersion(archiveVersion)) return "";
  return `  t3_fetch() {
    if ! command -v gh >/dev/null 2>&1; then
      printf 'Private WS runtime %s requires GitHub CLI authenticated for ${WS_RELEASES_REPOSITORY} on this host, or a coordinated runtime installation.\\n' "$T3_ARCHIVE_VERSION" >&2
      exit 1
    fi
    if ! gh release download "$T3_ARCHIVE_VERSION" --repo ${WS_RELEASES_REPOSITORY} --pattern "\${2##*/}" --dir "\${2%/*}"; then
      printf 'Could not download private WS runtime %s. Check gh authentication and access to ${WS_RELEASES_REPOSITORY} on this host.\\n' "$T3_ARCHIVE_VERSION" >&2
      exit 1
    fi
  }`;
}
